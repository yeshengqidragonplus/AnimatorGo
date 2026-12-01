using System;
using UnityEngine;

/// <summary>
/// VAT(顶点动画贴图)角色的播放控制,`pnpm vat` 生成的 prefab 挂着它。
///
/// 动画是着色器按时间自己播的(顶点位置提前烘在贴图里),这个组件**没有 Update**,只在换动画的那一刻把
/// 「播哪一段、从什么时候开始」写进这个渲染器的 MaterialPropertyBlock。几百个角色各播各的也没有逐帧的 CPU 开销;
/// 材质开了 GPU Instancing,同一个角色的实例会合成一批画。
///
///     var vat = GetComponent&lt;AnimatorGoVat&gt;();
///     vat.Play("walk");                 // 循环播
///     vat.Play("die", loop: false);     // 播一遍停在最后一帧;vat.IsDone 之后再接别的
///     vat.speed = 1.5f;
///
/// 不能做的:两条动画之间过渡(换动画是硬切)、运行时动骨骼(没有骨骼了)、换皮肤(一个 VAT 只烘了一套)。
/// </summary>
[DisallowMultipleComponent]
[RequireComponent(typeof(MeshRenderer))]
public class AnimatorGoVat : MonoBehaviour
{
    [Serializable]
    public struct Clip
    {
        public string name;
        /// <summary>这条动画在数据贴图里的第一帧</summary>
        public int firstFrame;
        /// <summary>帧间隔数(帧数 − 1);最后一帧是动画结尾的姿势</summary>
        public int intervals;
        /// <summary>秒</summary>
        public float duration;
        /// <summary>逐帧式的阶梯动画:两帧之间不插值</summary>
        public bool step;
    }

    public Clip[] clips = new Clip[0];
    /// <summary>启用时播哪条;空 = 第一条</summary>
    public string initialClip = "";
    public bool loop = true;
    [SerializeField] float m_Speed = 1f;
    /// <summary>启用时从动画的随机位置开始(一群角色不整齐划一)</summary>
    public bool randomStart;

    static readonly int ClipId = Shader.PropertyToID("_VatClip");
    static readonly int TimeId = Shader.PropertyToID("_VatTime");
    static readonly int ShaderTimeId = Shader.PropertyToID("_Time");

    MeshRenderer m_Renderer;
    MaterialPropertyBlock m_Block;
    int m_Current = -1;
    bool m_Loop = true;
    float m_Start;
    bool m_Manual;
    float m_ManualTime;

    /// <summary>正在播的动画名;还没播是 null</summary>
    public string Current { get { return m_Current < 0 ? null : clips[m_Current].name; } }

    /// <summary>播放速度;改的时候当前进度不跳</summary>
    public float speed
    {
        get { return m_Speed; }
        set
        {
            if (Mathf.Approximately(value, m_Speed)) return;
            float elapsed = Elapsed;
            m_Speed = value;
            // 着色器里 秒 = (现在 − 开始) × 速度:换速度时把「开始」挪一下,让进度接得上
            if (!m_Manual && Mathf.Abs(m_Speed) > 1e-6f) m_Start = Now - elapsed / m_Speed;
            Apply();
        }
    }

    /// <summary>当前这条动画已经播了多少秒(循环的会一直涨)</summary>
    public float Elapsed { get { return m_Manual ? m_ManualTime : (Now - m_Start) * m_Speed; } }

    /// <summary>不循环的动画播完了没有</summary>
    public bool IsDone { get { return m_Current >= 0 && !m_Loop && Elapsed >= clips[m_Current].duration; } }

    /// <summary>着色器里的 _Time.y(关卡开始以来的秒数);取同一个值,起点才对得上</summary>
    static float Now { get { return Shader.GetGlobalVector(ShaderTimeId).y; } }

    void OnEnable()
    {
        if (clips.Length == 0) return;
        int index = Find(initialClip);
        float offset = randomStart && clips[index < 0 ? 0 : index].duration > 0f ? UnityEngine.Random.value * clips[index < 0 ? 0 : index].duration : 0f;
        Play(index < 0 ? clips[0].name : initialClip, loop, offset);
    }

    public bool Has(string clip) { return Find(clip) >= 0; }

    /// <summary>换一条动画,从 offset 秒处开始。没有这条动画返回 false(不动)</summary>
    public bool Play(string clip, bool loop = true, float offset = 0f)
    {
        int index = Find(clip);
        if (index < 0) return false;
        m_Current = index;
        m_Loop = loop;
        m_Manual = false;
        m_Start = Mathf.Abs(m_Speed) > 1e-6f ? Now - offset / m_Speed : Now;
        Apply();
        return true;
    }

    /// <summary>定格在某条动画的某一秒(编辑器里看、截图、自己控制时间时用);之后调 Play 恢复自动播放</summary>
    public bool Sample(string clip, float seconds)
    {
        int index = Find(clip);
        if (index < 0) return false;
        m_Current = index;
        m_Loop = false;
        m_Manual = true;
        m_ManualTime = seconds;
        Apply();
        return true;
    }

    int Find(string clip)
    {
        if (string.IsNullOrEmpty(clip)) return clips.Length > 0 ? 0 : -1;
        for (int i = 0; i < clips.Length; i++) if (clips[i].name == clip) return i;
        return -1;
    }

    void Apply()
    {
        if (m_Current < 0) return;
        if (m_Renderer == null) m_Renderer = GetComponent<MeshRenderer>();
        if (m_Block == null) m_Block = new MaterialPropertyBlock();
        Clip c = clips[m_Current];
        m_Renderer.GetPropertyBlock(m_Block);
        m_Block.SetVector(ClipId, new Vector4(c.firstFrame, c.intervals, c.duration, (m_Loop ? 1f : 0f) + (c.step ? 2f : 0f)));
        m_Block.SetVector(TimeId, new Vector4(m_Start, m_Speed, m_Manual ? 1f : 0f, m_ManualTime));
        m_Renderer.SetPropertyBlock(m_Block);
    }
}
