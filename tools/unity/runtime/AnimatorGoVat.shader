// AnimatorGo:VAT(顶点动画贴图)。URP(2D Renderer、Universal Renderer 都能用),挂在 MeshRenderer 上。
// 内置管线用 AnimatorGoVatBuiltin.shader。数据的排法和解码见 docs/VAT.md,和 src/spine-convert/unity/vatEval.ts 是同一套规则。
//
// 整个角色是一张网格、一次绘制:每一帧每个顶点的位置提前烘在 _VatTex 里,顶点着色器按时间取两帧插值。CPU 不算骨骼、不蒙皮。
//   - 位置一个像素:RG = x(最高位是「这一帧到下一帧不插值」,剩 15 位),BA = y(16 位),按 _VatBounds 还原
//   - 部件(一个挂图)一个像素:RGBA = slot 颜色 × attachment 颜色(sRGB、直通 alpha);全 0 = 这一帧没挂这张图
//   - 不显示的部件把顶点收到屏幕外的同一个点(退化三角形),不占填充率
//   - 绘制顺序 = 网格里三角形的顺序;会挪位的 slot 在网格里有几份,每一刻只亮一份
//   - clipping 遮罩不走模板缓冲:多边形拆成凸块也烘在 _VatTex 里,顶点着色器算到每条边的距离,片元里在外面的丢掉(_VAT_CLIP)
// 输出预乘颜色。normal 和 additive 是同一段子网格(One OneMinusSrcAlpha,additive 的部件把 alpha 写成 0);
// multiply / screen 各自一段、各自一个材质,混合因子在材质上(_SrcBlend / _DstBlend),取 Spine 自己的。
// _VatClip / _VatTime 是每个实例一份的(MaterialPropertyBlock + GPU Instancing),所以这个着色器不走 SRP Batcher。
Shader "AnimatorGo/Vat"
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
        // 顶点位置是着色器里算的:合批会把顶点先变到世界空间再合并,必须关掉
        Tags { "Queue" = "Transparent" "RenderType" = "Transparent" "RenderPipeline" = "UniversalPipeline" "IgnoreProjector" = "True" "DisableBatching" = "True" }

        Blend [_SrcBlend] [_DstBlend], One [_DstBlend]
        Cull Off
        ZWrite Off

        Pass
        {
            HLSLPROGRAM
            #pragma vertex VatVertex
            #pragma fragment VatFragment
            #pragma multi_compile_instancing
            #pragma shader_feature_local _VAT_MULTI_PAGE
            #pragma shader_feature_local _VAT_CLIP

            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"
            // SRGBToLinear
            #include "Packages/com.unity.render-pipelines.core/ShaderLibrary/Color.hlsl"

            TEXTURE2D(_MainTex);
            SAMPLER(sampler_MainTex);
            TEXTURE2D(_MainTex1);
            TEXTURE2D(_MainTex2);
            TEXTURE2D(_MainTex3);
            TEXTURE2D(_VatTex);
            // 数据贴图必须逐像素原样取(不过滤、不重复),不靠导入设置。Unity 按名字里的 Point / Clamp 认采样方式;
            // ⚠️ 不能就叫 sampler_PointClamp —— URP 自己声明过这个名字,重定义编不过
            SAMPLER(sampler_VatPointClamp);

            CBUFFER_START(UnityPerMaterial)
                float4 _VatBounds;
                float4 _VatLayout;
                half4 _Color;
            CBUFFER_END

            UNITY_INSTANCING_BUFFER_START(VatProps)
                UNITY_DEFINE_INSTANCED_PROP(float4, _VatClip)
                UNITY_DEFINE_INSTANCED_PROP(float4, _VatTime)
            UNITY_INSTANCING_BUFFER_END(VatProps)

            struct Attributes
            {
                float3 positionOS : POSITION;
                float2 uv : TEXCOORD0;
                // xy = 这个顶点的位置像素(u,帧内第几行),zw = 它所属部件的像素
                float4 vat : TEXCOORD1;
                // x = 图集第几页,y = 1 是 additive,zw = 裁它的遮罩凸块在数据贴图里的格子(x < 0 = 不裁)
                float4 flags : TEXCOORD2;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            struct Varyings
            {
                float4 positionCS : SV_POSITION;
                float2 uv : TEXCOORD0;
                half4 color : COLOR;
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
                return SAMPLE_TEXTURE2D_LOD(_VatTex, sampler_VatPointClamp, uv, 0);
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
                Varyings o = (Varyings)0;
                UNITY_SETUP_INSTANCE_ID(input);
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
                // 全 0 = 这一帧没挂这张图:整段不画;下一帧才摘掉的,颜色停在这一帧上,不往 0 渐变。
                // 挂着但透明(slot 的 alpha 动画淡到 0)不是全 0,照常插值;最后不到半个灰阶的也不画(看不见,省填充率)
                float shown = step(0.5 / 255.0, max(max(c0.r, c0.g), max(c0.b, c0.a)));
                float next = step(0.5 / 255.0, max(max(c1.r, c1.g), max(c1.b, c1.a)));
                half4 tint = lerp(c0, c1, blend * next);
                shown *= step(0.5 / 255.0, tint.a);
                #if defined(_VAT_CLIP)
                    VatClipDistances(input.flags.zw, clip.x + f0, clip.x + f1, blend, position, shown, o.clip0, o.clip1, o.clip2, o.clip3);
                #endif
                #ifndef UNITY_COLORSPACE_GAMMA
                    tint.rgb = SRGBToLinear(tint.rgb);
                #endif

                o.positionCS = shown > 0.5 ? TransformObjectToHClip(float3(position, input.positionOS.z)) : float4(2.0, 2.0, 2.0, 1.0);
                o.uv = input.uv;
                o.color = tint * _Color;
                o.flags = input.flags.xy;
                return o;
            }

            half4 VatFragment(Varyings input) : SV_Target
            {
                #if defined(_VAT_CLIP)
                    float4 nearest = min(min(input.clip0, input.clip1), min(input.clip2, input.clip3));
                    clip(min(min(nearest.x, nearest.y), min(nearest.z, nearest.w)));
                #endif
                #if defined(_VAT_MULTI_PAGE)
                    // 图集不带 mipmap,按 LOD 0 取:分支里不能用要算梯度的采样
                    half4 c;
                    if (input.flags.x < 0.5) c = SAMPLE_TEXTURE2D_LOD(_MainTex, sampler_MainTex, input.uv, 0);
                    else if (input.flags.x < 1.5) c = SAMPLE_TEXTURE2D_LOD(_MainTex1, sampler_MainTex, input.uv, 0);
                    else if (input.flags.x < 2.5) c = SAMPLE_TEXTURE2D_LOD(_MainTex2, sampler_MainTex, input.uv, 0);
                    else c = SAMPLE_TEXTURE2D_LOD(_MainTex3, sampler_MainTex, input.uv, 0);
                #else
                    half4 c = SAMPLE_TEXTURE2D(_MainTex, sampler_MainTex, input.uv);
                #endif
                c *= input.color;
                // 图集是直通 alpha 的:乘完颜色再预乘。additive = 预乘颜色照写、alpha 写 0
                c.rgb *= c.a;
                c.a *= 1.0 - step(0.5, input.flags.y);
                return c;
            }
            ENDHLSL
        }
    }
}
