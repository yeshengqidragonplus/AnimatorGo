using System;
using System.IO;
using System.Linq;
using System.Reflection;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.U2D.Animation;

/// <summary>
/// 把 VAT 产物(`pnpm vat` 的 `<名字>_vat.prefab`)逐帧渲成 PNG;旁边有正常动画的 prefab(`pnpm unity` 的 `<名字>.prefab`)
/// 的话,**用同一个相机、同样的时刻**也渲一份,两套图逐像素可比 —— VAT 画得对不对,拿已经验过的正常动画当参照。
///
/// VAT 的时间是着色器里的,这里用 AnimatorGoVat.Sample(动画, 秒) 定格(按名字反射调用,不依赖运行时脚本的程序集);
/// 相机按 VAT 网格的包围盒固定(那是全部动画里到过的范围),整条动画不动。
///
/// 环境变量:
///   ANIMATORGO_RENDER_PREFABS  逗号分隔的骨架名(不带 _vat);空 = 全部
///   ANIMATORGO_RENDER_CLIPS    逗号分隔的动画名;空 = 全部
///   ANIMATORGO_RENDER_STEPS    每条动画采几帧,默认 4
///   ANIMATORGO_RENDER_CROWD    一个数:额外摆这么多个实例各播各的渲一张,并报这一帧的批次数(看 GPU Instancing 生没生效)
/// 输出到工程目录下 RendersVat/:`<名字>_<动画>_<i>_vat.png` 和 `_normal.png`。
///
/// 批处理:Unity.exe -batchmode -quit -projectPath 工程 -executeMethod AnimatorGoRenderVat.Render -logFile 日志(不能加 -nographics)
/// </summary>
public static class AnimatorGoRenderVat
{
    const string AssetRoot = "Assets/AnimatorGo";
    const int Size = 720;

    [MenuItem("Tools/AnimatorGo/渲染 VAT 帧到 RendersVat")]
    public static void Render()
    {
        // 正常动画那份里的 SkinnedMeshRenderer 受工程 Quality 的蒙皮根数限制,batchmode 的默认档只有 1 根(见 AnimatorGoRender)
        SkinWeights original = QualitySettings.skinWeights;
        QualitySettings.skinWeights = SkinWeights.FourBones;
        try { RenderAll(); }
        finally { QualitySettings.skinWeights = original; }
    }

    static void RenderAll()
    {
        string[] prefabFilter = Split(Environment.GetEnvironmentVariable("ANIMATORGO_RENDER_PREFABS"));
        string[] clipFilter = Split(Environment.GetEnvironmentVariable("ANIMATORGO_RENDER_CLIPS"));
        int steps = int.TryParse(Environment.GetEnvironmentVariable("ANIMATORGO_RENDER_STEPS"), out int s) && s > 0 ? s : 4;
        int crowd = int.TryParse(Environment.GetEnvironmentVariable("ANIMATORGO_RENDER_CROWD"), out int c) ? c : 0;
        string outDir = Path.Combine(Directory.GetCurrentDirectory(), "RendersVat");
        Directory.CreateDirectory(outDir);

        EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
        var cam = new GameObject("cam").AddComponent<Camera>();
        cam.orthographic = true;
        cam.clearFlags = CameraClearFlags.SolidColor;
        cam.backgroundColor = new Color(0.2f, 0.2f, 0.22f, 1f);
        var rt = new RenderTexture(Size, Size, 24, RenderTextureFormat.ARGB32);
        cam.targetTexture = rt;

        int written = 0;
        foreach (string guid in AssetDatabase.FindAssets("t:Prefab", new[] { AssetRoot }))
        {
            string path = AssetDatabase.GUIDToAssetPath(guid);
            string prefabName = Path.GetFileNameWithoutExtension(path);
            if (!prefabName.EndsWith("_vat")) continue;
            string name = prefabName.Substring(0, prefabName.Length - 4);
            if (prefabFilter.Length > 0 && !prefabFilter.Contains(name)) continue;

            var vatRoot = (GameObject)PrefabUtility.InstantiatePrefab(AssetDatabase.LoadAssetAtPath<GameObject>(path));
            Component vat = vatRoot.GetComponent("AnimatorGoVat");
            var renderer = vatRoot.GetComponent<MeshRenderer>();
            if (vat == null || renderer == null)
            {
                Debug.LogError($"AnimatorGo VAT:{path} 上没有 AnimatorGoVat / MeshRenderer(脚本没编过?GUID 对不上?)");
                UnityEngine.Object.DestroyImmediate(vatRoot);
                continue;
            }
            MethodInfo sample = vat.GetType().GetMethod("Sample");
            var so = new SerializedObject(vat);
            SerializedProperty clips = so.FindProperty("clips");
            Mesh vatMesh = vatRoot.GetComponent<MeshFilter>().sharedMesh;
            Debug.Log($"AnimatorGo VAT:{prefabName} 网格 {vatMesh.vertexCount} 个顶点、{vatMesh.subMeshCount} 段子网格、{renderer.sharedMaterials.Length} 个材质槽," +
                $"{clips.arraySize} 条动画,着色器 {renderer.sharedMaterial.shader.name}(supported={renderer.sharedMaterial.shader.isSupported})," +
                $"关键字 [{string.Join(" ", renderer.sharedMaterial.shaderKeywords)}],包围盒 {renderer.bounds}");

            // 相机按 VAT 网格的包围盒固定
            Bounds b = renderer.bounds;
            cam.transform.position = new Vector3(b.center.x, b.center.y, -10f);
            cam.orthographicSize = Mathf.Max(b.extents.y, b.extents.x) * 1.05f + 0.01f;

            // 旁边的正常动画 prefab:Assets/AnimatorGo/<名字>/<名字>.prefab。两个角色各放一层,相机一次只看一层 ——
            // ⚠️ 不能靠开关物体来轮流渲:Animator 一关一开状态就丢了,wave(全是 SkinnedMeshRenderer + Blend Shape)渲出来一团乱
            var normalPrefab = AssetDatabase.LoadAssetAtPath<GameObject>($"{AssetRoot}/{name}/{name}.prefab");
            SetLayer(vatRoot, VatLayer);

            try
            {
                for (int k = 0; k < clips.arraySize; k++)
                {
                    SerializedProperty clip = clips.GetArrayElementAtIndex(k);
                    string clipName = clip.FindPropertyRelative("name").stringValue;
                    float duration = clip.FindPropertyRelative("duration").floatValue;
                    int intervals = clip.FindPropertyRelative("intervals").intValue;
                    if (clipFilter.Length > 0 && !clipFilter.Contains(clipName)) continue;

                    // 每条动画换一个干净的实例(和 AnimatorGoRender 一样),免得上一条动画的状态带进来
                    GameObject normalRoot = null;
                    Animator animator = null;
                    if (normalPrefab != null)
                    {
                        normalRoot = (GameObject)PrefabUtility.InstantiatePrefab(normalPrefab);
                        SetLayer(normalRoot, NormalLayer);
                        animator = normalRoot.GetComponent<Animator>();
                        foreach (SkinnedMeshRenderer smr in normalRoot.GetComponentsInChildren<SkinnedMeshRenderer>(true)) smr.forceMatrixRecalculationPerRender = true;
                        if (animator != null) animator.Rebind();
                    }
                    try
                    {
                        for (int i = 0; i < steps; i++)
                        {
                            // 取样时刻对到 VAT 的帧上、再往帧里挪十分之一帧(30 fps 下 3 毫秒)。VAT 是按帧重采样的:阶梯键 / 换图在两帧之间
                            // 发生的,VAT 到下一帧才变(差不到一帧,是它本来的样子),拿帧中间的时刻比等于在比这个;而正好踩在帧上的时刻,
                            // 两边各自的浮点舍入可能一个落在这一帧、一个落在上一帧,正常动画那边有的键还特意挪了 1 毫秒
                            float t = intervals > 0 ? (float)(duration * (Math.Round((double)intervals * i / steps) + 0.1) / intervals) : 0f;
                            string stem = Path.Combine(outDir, $"{name}_{Safe(clipName)}_{i}");

                            sample.Invoke(vat, new object[] { clipName, t });
                            cam.cullingMask = 1 << VatLayer;
                            cam.Render();
                            File.WriteAllBytes(stem + "_vat.png", ReadPng(rt));
                            written++;

                            // 内置管线的那个着色器:工程里有它的话(手动拷进来),换上去再渲一张。它的通道没有 LightMode,URP 下也会画,
                            // 两张图应该一样 —— 用来查两个着色器是不是同一套算法、内置的那个编不编得过
                            Shader builtin = Environment.GetEnvironmentVariable("ANIMATORGO_RENDER_BUILTIN") == "1" ? Shader.Find("AnimatorGo/Vat (Built-in)") : null;
                            if (builtin != null)
                            {
                                // 每段子网格一个材质(multiply / screen 各自一段),都换;属性和关键字跟着材质拷过去
                                Material[] originals = renderer.sharedMaterials;
                                Material[] swapped = originals.Select(m => new Material(m) { shader = builtin }).ToArray();
                                renderer.sharedMaterials = swapped;
                                cam.Render();
                                File.WriteAllBytes(stem + "_vatbuiltin.png", ReadPng(rt));
                                renderer.sharedMaterials = originals;
                                foreach (Material m in swapped) UnityEngine.Object.DestroyImmediate(m);
                                written++;
                            }

                            if (normalRoot == null || animator == null) continue;
                            // 状态名 = 剪辑名 = <骨架>@<动画>;Play 到指定进度后 Update(0) 求值(含 Write Defaults)
                            animator.Play($"{name}@{clipName}", 0, duration > 0f ? t / duration : 0f);
                            animator.Update(0f);
                            foreach (SpriteSkin skin in normalRoot.GetComponentsInChildren<SpriteSkin>(false))
                            {
                                skin.alwaysUpdate = true;
                                DeformNow(skin);
                            }
                            cam.cullingMask = 1 << NormalLayer;
                            cam.Render();
                            File.WriteAllBytes(stem + "_normal.png", ReadPng(rt));
                            written++;
                        }
                    }
                    finally
                    {
                        if (normalRoot != null) UnityEngine.Object.DestroyImmediate(normalRoot);
                    }
                }

                cam.cullingMask = 1 << VatLayer;
                if (crowd > 0 && clips.arraySize > 0) written += RenderCrowd(cam, rt, vatRoot, clips, crowd, Path.Combine(outDir, $"{name}_crowd.png"));
            }
            finally
            {
                UnityEngine.Object.DestroyImmediate(vatRoot);
            }
        }

        cam.targetTexture = null;
        rt.Release();
        Debug.Log($"AnimatorGo VAT 渲染:写了 {written} 张到 {outDir}");
    }

    /// <summary>
    /// 把两个 VAT 着色器按手机上的图形接口(GLES3 / Vulkan / Metal)和本机的 D3D11 各交叉编译一遍,每种关键字组合都编,
    /// 报编不编得过。手机上实跑不了的时候,至少知道着色器在那边不会是粉红的 —— 顶点着色器里取贴图、循环、局部数组这些,
    /// 各家编译器挑的地方不一样。只验「编得过」,不验「画得对」。
    /// 批处理:Unity.exe -batchmode -quit -projectPath 工程 -executeMethod AnimatorGoRenderVat.CompileShaders -logFile 日志
    /// </summary>
    [MenuItem("Tools/AnimatorGo/VAT 着色器按各平台编译一遍")]
    public static void CompileShaders()
    {
        var platforms = new (UnityEditor.Rendering.ShaderCompilerPlatform api, BuildTarget target)[]
        {
            (UnityEditor.Rendering.ShaderCompilerPlatform.D3D, BuildTarget.StandaloneWindows64),
            (UnityEditor.Rendering.ShaderCompilerPlatform.GLES3x, BuildTarget.Android),
            (UnityEditor.Rendering.ShaderCompilerPlatform.Vulkan, BuildTarget.Android),
            (UnityEditor.Rendering.ShaderCompilerPlatform.Metal, BuildTarget.iOS),
        };
        string[][] keywordSets =
        {
            new string[0],
            new[] { "_VAT_CLIP" },
            new[] { "_VAT_MULTI_PAGE" },
            new[] { "_VAT_CLIP", "_VAT_MULTI_PAGE" },
            new[] { "_VAT_CLIP", "INSTANCING_ON" },
        };
        int failed = 0, compiled = 0;
        foreach (string shaderName in new[] { "AnimatorGo/Vat", "AnimatorGo/Vat (Built-in)" })
        {
            Shader shader = Shader.Find(shaderName);
            if (shader == null)
            {
                Debug.Log($"AnimatorGo VAT 着色器:工程里没有 {shaderName},跳过");
                continue;
            }
            ShaderData.Pass pass = ShaderUtil.GetShaderData(shader).GetSubshader(0).GetPass(0);
            foreach (var platform in platforms)
            {
                foreach (string[] keywords in keywordSets)
                {
                    foreach (UnityEditor.Rendering.ShaderType stage in new[] { UnityEditor.Rendering.ShaderType.Vertex, UnityEditor.Rendering.ShaderType.Fragment })
                    {
                        ShaderData.VariantCompileInfo info = pass.CompileVariant(stage, keywords, platform.api, platform.target);
                        compiled++;
                        string errors = string.Join(" | ", info.Messages.Where(m => m.severity == UnityEditor.Rendering.ShaderCompilerMessageSeverity.Error).Select(m => $"{m.message}({m.line} 行)"));
                        if (info.Success && errors.Length == 0) continue;
                        failed++;
                        Debug.LogError($"AnimatorGo VAT 着色器:{shaderName} 在 {platform.api} 上编不过({stage},关键字 [{string.Join(" ", keywords)}]):{errors}");
                    }
                }
            }
        }
        Debug.Log($"AnimatorGo VAT 着色器:编了 {compiled} 个变体,{failed} 个编不过");
    }

    /// 摆 count 个实例,各播各的动画、各在各的进度上,渲一张;报这一帧的批次数
    static int RenderCrowd(Camera cam, RenderTexture rt, GameObject vatRoot, SerializedProperty clips, int count, string file)
    {
        Bounds b = vatRoot.GetComponent<MeshRenderer>().bounds;
        int columns = Mathf.CeilToInt(Mathf.Sqrt(count));
        int rows = Mathf.CeilToInt((float)count / columns);
        float stepX = b.size.x * 0.6f + 0.01f, stepY = b.size.y * 0.6f + 0.01f;
        var copies = new GameObject[count];
        for (int i = 0; i < count; i++)
        {
            GameObject go = UnityEngine.Object.Instantiate(vatRoot);
            go.transform.position = new Vector3((i % columns) * stepX, -(i / columns) * stepY, 0f);
            Component vat = go.GetComponent("AnimatorGoVat");
            SerializedProperty clip = clips.GetArrayElementAtIndex(i % clips.arraySize);
            float duration = clip.FindPropertyRelative("duration").floatValue;
            vat.GetType().GetMethod("Sample").Invoke(vat, new object[] { clip.FindPropertyRelative("name").stringValue, duration * ((i * 37) % 100) / 100f });
            copies[i] = go;
        }
        vatRoot.SetActive(false);
        try
        {
            float w = (columns - 1) * stepX + b.size.x, h = (rows - 1) * stepY + b.size.y;
            cam.transform.position = new Vector3(b.center.x + (columns - 1) * stepX / 2f, b.center.y - (rows - 1) * stepY / 2f, -10f);
            cam.orthographicSize = Mathf.Max(w, h) / 2f * 1.05f;
            cam.Render();
            File.WriteAllBytes(file, ReadPng(rt));
            Material material = copies[0].GetComponent<MeshRenderer>().sharedMaterial;
            Debug.Log($"AnimatorGo VAT 人群:{count} 个实例,材质 enableInstancing={material.enableInstancing}," +
                $"UnityStats batches={UnityStats.batches} drawCalls={UnityStats.drawCalls} instancedBatches={UnityStats.instancedBatches} setPassCalls={UnityStats.setPassCalls}" +
                "(batchmode 里这几个数可能不更新,是 0 就不能当证据)");
            return 1;
        }
        finally
        {
            foreach (GameObject go in copies) UnityEngine.Object.DestroyImmediate(go);
            vatRoot.SetActive(true);
        }
    }

    // 用户工程一般用不到的两层
    const int VatLayer = 30;
    const int NormalLayer = 31;

    static void SetLayer(GameObject root, int layer)
    {
        foreach (Transform t in root.GetComponentsInChildren<Transform>(true)) t.gameObject.layer = layer;
    }

    static readonly MethodInfo DeformMethod = typeof(SpriteSkin).GetMethod("DeformForPreviewUpdate", BindingFlags.Instance | BindingFlags.NonPublic);

    static void DeformNow(SpriteSkin skin)
    {
        if (DeformMethod != null) DeformMethod.Invoke(skin, null);
        else skin.OnPreviewUpdate();
    }

    static string Safe(string name)
    {
        foreach (char ch in Path.GetInvalidFileNameChars()) name = name.Replace(ch, '_');
        return name;
    }

    static string[] Split(string value)
    {
        if (string.IsNullOrEmpty(value)) return new string[0];
        return value.Split(',').Select(x => x.Trim()).Where(x => x.Length > 0).ToArray();
    }

    static byte[] ReadPng(RenderTexture rt)
    {
        RenderTexture previous = RenderTexture.active;
        RenderTexture.active = rt;
        var tex = new Texture2D(rt.width, rt.height, TextureFormat.RGBA32, false);
        tex.ReadPixels(new Rect(0, 0, rt.width, rt.height), 0, 0);
        tex.Apply();
        RenderTexture.active = previous;
        byte[] png = tex.EncodeToPNG();
        UnityEngine.Object.DestroyImmediate(tex);
        return png;
    }
}
