// AnimatorGo:VAT(顶点动画贴图)。内置管线,挂在 MeshRenderer 上。URP 用 AnimatorGoVat.shader,规则完全相同(见那边的说明和 docs/VAT.md)。
// ⚠️ 这里取数据贴图用的是贴图自己的采样设置,所以 _VatTex 的导入设置必须是 Point + Clamp(导出时写好的 .meta 就是)。
Shader "AnimatorGo/Vat (Built-in)"
{
    Properties
    {
        [NoScaleOffset] _MainTex ("Atlas 0", 2D) = "white" {}
        [NoScaleOffset] _MainTex1 ("Atlas 1", 2D) = "white" {}
        [NoScaleOffset] _MainTex2 ("Atlas 2", 2D) = "white" {}
        [NoScaleOffset] _MainTex3 ("Atlas 3", 2D) = "white" {}
        [NoScaleOffset] _VatTex ("VAT Data", 2D) = "black" {}
        _VatBounds ("Bounds (min xy, size xy)", Vector) = (0, 0, 1, 1)
        _VatLayout ("Layout (rows per frame, 1 / height, 1 / width)", Vector) = (1, 1, 1, 0)
        _VatClip ("Clip (first frame, intervals, duration, 1 = loop + 2 = no lerp)", Vector) = (0, 0, 1, 1)
        _VatTime ("Time (start, speed, 1 = manual, manual time)", Vector) = (0, 1, 0, 0)
        _Color ("Tint", Color) = (1, 1, 1, 1)
        [Toggle(_VAT_MULTI_PAGE)] _VatMultiPage ("More Than One Atlas Page", Float) = 0
        [Toggle(_VAT_CLIP)] _VatClipOn ("Has Clipping Masks", Float) = 0
        // 这一段子网格的混合因子(预乘颜色):normal / additive 是 One OneMinusSrcAlpha,multiply 是 DstColor OneMinusSrcAlpha,screen 是 One OneMinusSrcColor
        [Enum(UnityEngine.Rendering.BlendMode)] _SrcBlend ("Src Blend", Float) = 1
        [Enum(UnityEngine.Rendering.BlendMode)] _DstBlend ("Dst Blend", Float) = 10
    }

    SubShader
    {
        Tags { "Queue" = "Transparent" "RenderType" = "Transparent" "IgnoreProjector" = "True" "DisableBatching" = "True" "PreviewType" = "Plane" }

        Blend [_SrcBlend] [_DstBlend], One [_DstBlend]
        Cull Off
        Lighting Off
        ZWrite Off

        Pass
        {
            CGPROGRAM
            #pragma vertex VatVertex
            #pragma fragment VatFragment
            #pragma target 3.0
            #pragma multi_compile_instancing
            #pragma shader_feature_local _VAT_MULTI_PAGE
            #pragma shader_feature_local _VAT_CLIP

            #include "UnityCG.cginc"

            sampler2D _MainTex;
            sampler2D _MainTex1;
            sampler2D _MainTex2;
            sampler2D _MainTex3;
            sampler2D _VatTex;
            float4 _VatBounds;
            float4 _VatLayout;
            fixed4 _Color;

            UNITY_INSTANCING_BUFFER_START(VatProps)
                UNITY_DEFINE_INSTANCED_PROP(float4, _VatClip)
                UNITY_DEFINE_INSTANCED_PROP(float4, _VatTime)
            UNITY_INSTANCING_BUFFER_END(VatProps)

            struct Attributes
            {
                float4 vertex : POSITION;
                float2 uv : TEXCOORD0;
                float4 vat : TEXCOORD1;
                float4 flags : TEXCOORD2;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            struct Varyings
            {
                float4 positionCS : SV_POSITION;
                float2 uv : TEXCOORD0;
                fixed4 color : COLOR;
                half2 flags : TEXCOORD1;
                #if defined(_VAT_CLIP)
                    float4 clip0 : TEXCOORD2;
                    float4 clip1 : TEXCOORD3;
                    float4 clip2 : TEXCOORD4;
                    float4 clip3 : TEXCOORD5;
                #endif
                UNITY_VERTEX_OUTPUT_STEREO
            };

            float4 VatTexel(float2 cell, float frame)
            {
                float2 uv = float2(cell.x, (frame * _VatLayout.x + cell.y + 0.5) * _VatLayout.y);
                return tex2Dlod(_VatTex, float4(uv, 0, 0));
            }

            float2 VatPosition(float4 texel, out float hold)
            {
                float4 b = round(texel * 255.0);
                hold = step(128.0, b.r);
                float x = ((b.r - hold * 128.0) * 256.0 + b.g) / 32767.0;
                float y = (b.b * 256.0 + b.a) / 65535.0;
                return _VatBounds.xy + float2(x, y) * _VatBounds.zw;
            }

            #if defined(_VAT_CLIP)
            // 被遮罩裁的部件:这个顶点到凸块每条边的有向距离(在凸块里面是正的)。距离对位置是线性的,光栅化插值出来就是
            // 每个像素到边的距离,片元里哪条是负的就丢掉。凸块 = 数据贴图里的一小段:头(R = 这一帧几个顶点,G = 255 是
            // 「这一帧不裁」,B = 255 是「到下一帧不插值」),后面跟着顶点(逆时针,和别的顶点同一种写法)
            void VatClipDistances(float2 cell, float frame0, float frame1, float blend, float2 position, inout float shown, out float4 d0, out float4 d1, out float4 d2, out float4 d3)
            {
                d0 = 1.0;
                d1 = 1.0;
                d2 = 1.0;
                d3 = 1.0;
                UNITY_BRANCH
                if (cell.x < 0.0) return;
                float4 head = round(VatTexel(cell, frame0) * 255.0);
                float count = min(head.r, 16.0);
                UNITY_BRANCH
                if (count < 2.5)
                {
                    // 没有多边形:要么这一帧不裁(放行),要么这一块这一帧是空的(这份几何不画)
                    shown *= step(128.0, head.g);
                    return;
                }
                float w = blend * (1.0 - step(128.0, head.b));
                float2 points[16];
                float unused;
                for (int i = 0; i < 16; i++)
                {
                    points[i] = float2(0.0, 0.0);
                    UNITY_BRANCH
                    if (i < count)
                    {
                        float2 c = float2(cell.x + (i + 1.0) * _VatLayout.z, cell.y);
                        points[i] = lerp(VatPosition(VatTexel(c, frame0), unused), VatPosition(VatTexel(c, frame1), unused), w);
                    }
                }
                float dist[16];
                for (int k = 0; k < 16; k++)
                {
                    dist[k] = 1.0;
                    if (k < count)
                    {
                        float2 a = points[k];
                        float2 b = points[0];
                        if (k + 1 < count) b = points[min(k + 1, 15)];
                        float2 e = b - a;
                        dist[k] = (e.x * (position.y - a.y) - e.y * (position.x - a.x)) / max(length(e), 1e-6);
                    }
                }
                d0 = float4(dist[0], dist[1], dist[2], dist[3]);
                d1 = float4(dist[4], dist[5], dist[6], dist[7]);
                d2 = float4(dist[8], dist[9], dist[10], dist[11]);
                d3 = float4(dist[12], dist[13], dist[14], dist[15]);
            }
            #endif

            Varyings VatVertex(Attributes input)
            {
                Varyings o;
                UNITY_SETUP_INSTANCE_ID(input);
                UNITY_INITIALIZE_OUTPUT(Varyings, o);
                UNITY_INITIALIZE_VERTEX_OUTPUT_STEREO(o);

                float4 clip = UNITY_ACCESS_INSTANCED_PROP(VatProps, _VatClip);
                float4 time = UNITY_ACCESS_INSTANCED_PROP(VatProps, _VatTime);
                float seconds = time.z > 0.5 ? time.w : (_Time.y - time.x) * time.y;
                float flags = clip.w;
                float noLerp = step(2.0, flags);
                float loop = step(1.0, flags - noLerp * 2.0);
                float phase = clip.z > 0.0 ? seconds / clip.z : 0.0;
                phase = loop > 0.5 ? frac(phase) : saturate(phase);
                float at = phase * clip.y;
                float f0 = min(floor(at), clip.y);
                float f1 = min(f0 + 1.0, clip.y);
                float blend = (at - f0) * (1.0 - noLerp);

                float hold0, hold1;
                float2 p0 = VatPosition(VatTexel(input.vat.xy, clip.x + f0), hold0);
                float2 p1 = VatPosition(VatTexel(input.vat.xy, clip.x + f1), hold1);
                float2 position = lerp(p0, p1, blend * (1.0 - hold0));

                float4 c0 = VatTexel(input.vat.zw, clip.x + f0);
                float4 c1 = VatTexel(input.vat.zw, clip.x + f1);
                float shown = step(0.5 / 255.0, max(max(c0.r, c0.g), max(c0.b, c0.a)));
                float next = step(0.5 / 255.0, max(max(c1.r, c1.g), max(c1.b, c1.a)));
                float4 tint = lerp(c0, c1, blend * next);
                shown *= step(0.5 / 255.0, tint.a);
                #if defined(_VAT_CLIP)
                    VatClipDistances(input.flags.zw, clip.x + f0, clip.x + f1, blend, position, shown, o.clip0, o.clip1, o.clip2, o.clip3);
                #endif
                #ifndef UNITY_COLORSPACE_GAMMA
                    tint.rgb = GammaToLinearSpace(tint.rgb);
                #endif

                o.positionCS = shown > 0.5 ? UnityObjectToClipPos(float4(position, input.vertex.z, 1.0)) : float4(2.0, 2.0, 2.0, 1.0);
                o.uv = input.uv;
                o.color = tint * _Color;
                o.flags = input.flags.xy;
                return o;
            }

            fixed4 VatFragment(Varyings input) : SV_Target
            {
                #if defined(_VAT_CLIP)
                    float4 nearest = min(min(input.clip0, input.clip1), min(input.clip2, input.clip3));
                    clip(min(min(nearest.x, nearest.y), min(nearest.z, nearest.w)));
                #endif
                #if defined(_VAT_MULTI_PAGE)
                    fixed4 c;
                    if (input.flags.x < 0.5) c = tex2Dlod(_MainTex, float4(input.uv, 0, 0));
                    else if (input.flags.x < 1.5) c = tex2Dlod(_MainTex1, float4(input.uv, 0, 0));
                    else if (input.flags.x < 2.5) c = tex2Dlod(_MainTex2, float4(input.uv, 0, 0));
                    else c = tex2Dlod(_MainTex3, float4(input.uv, 0, 0));
                #else
                    fixed4 c = tex2D(_MainTex, input.uv);
                #endif
                c *= input.color;
                c.rgb *= c.a;
                c.a *= 1.0 - step(0.5, input.flags.y);
                return c;
            }
            ENDCG
        }
    }
}
