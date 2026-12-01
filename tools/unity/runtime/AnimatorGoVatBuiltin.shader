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
        _VatLayout ("Layout (rows per frame, 1 / height)", Vector) = (1, 1, 0, 0)
        _VatClip ("Clip (first frame, intervals, duration, 1 = loop + 2 = no lerp)", Vector) = (0, 0, 1, 1)
        _VatTime ("Time (start, speed, 1 = manual, manual time)", Vector) = (0, 1, 0, 0)
        _Color ("Tint", Color) = (1, 1, 1, 1)
        [Toggle(_VAT_MULTI_PAGE)] _VatMultiPage ("More Than One Atlas Page", Float) = 0
    }

    SubShader
    {
        Tags { "Queue" = "Transparent" "RenderType" = "Transparent" "IgnoreProjector" = "True" "DisableBatching" = "True" "PreviewType" = "Plane" }

        Blend One OneMinusSrcAlpha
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
                float2 flags : TEXCOORD2;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            struct Varyings
            {
                float4 positionCS : SV_POSITION;
                float2 uv : TEXCOORD0;
                fixed4 color : COLOR;
                half2 flags : TEXCOORD1;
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
                #ifndef UNITY_COLORSPACE_GAMMA
                    tint.rgb = GammaToLinearSpace(tint.rgb);
                #endif

                o.positionCS = shown > 0.5 ? UnityObjectToClipPos(float4(position, input.vertex.z, 1.0)) : float4(2.0, 2.0, 2.0, 1.0);
                o.uv = input.uv;
                o.color = tint * _Color;
                o.flags = input.flags;
                return o;
            }

            fixed4 VatFragment(Varyings input) : SV_Target
            {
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
