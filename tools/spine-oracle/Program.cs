// 约束求解的标准答案:用**用户自己工程里的** Spine 运行时(spine-csharp)把骨架在各时刻的骨骼世界矩阵导出来,
// 给 src/spine-eval/constraints.ts 当参照(src/spine-eval/constraints.oracle.test.ts)。
//
// 这里只调运行时的公开 API,不包含、也不参考它的源码 —— 约束求解器是自己推导自己写的,运行时只当黑盒答案
// (docs/DECISIONS.md:不复制 / 移植 / 翻译 Spine Runtime 源码)。要有 Spine 授权才能用运行时,所以它不进仓库,
// 编译时从外面指进来;导出的参照数据放 res/spine-oracle/(res/ 不进版本库)。
//
// 用法(3.8 的运行时读 3.8 的骨架,4.1 的读 4.x 的,各编一次):
//   dotnet run --project tools/spine-oracle --artifacts-path <临时目录> -p:SpineCSharp=<…/spine-csharp> -- <输出目录> <清单文件> [每条动画最多几个时刻=24]
// 清单文件一行一个 .skel / .skel.bytes 的路径(也可以是 .json,走运行时的 JSON 读取器);图集取同目录同名的 .atlas.txt / .atlas。
// 每个骨架、每套要比的皮肤写一个 JSON:骨骼名、setup 姿势、每条动画若干时刻的姿势(每根骨骼 a b c d worldX worldY),外加 index.json。
// 时刻:整段均分的 N 个(多半落在两帧之间 —— 验求解器,连同曲线求值),各自再配一个最近的 30 fps 整帧时刻
// (验「约束烘成关键帧」:烘出来的键在整帧上和原动画一致,两帧之间是线性插值)。
// 皮肤:不套皮肤导一份;带「皮肤专属的骨骼 / 约束」的皮肤再各导一份(最多两套)—— 这些约束只在套了那套皮肤时生效。
// ⚠️ 没启用的骨骼(皮肤专属、当前皮肤里没有)不会被更新,矩阵是 0 或者上一套皮肤留下的旧值 —— `active` 里标了,比的时候跳过。
//
// 另一个模式:只读图集,把运行时读出来的每个区域导出来(验图集的版本转换,src/spine-convert/skel/atlasFormat.ts)——
//   … -- --atlas <输出文件> <清单文件>
// 清单文件一行一个 .atlas / .atlas.txt。输出一个 JSON 数组,每个图集一项:读不进来的带 error,读进来的列出每个区域
// (名字、所在页的名字 / 尺寸 / 格式 / 过滤 / 平铺、x y、宽高、uv、裁剪偏移、原始尺寸、旋转、序号)。
// 两个版本的运行时字段不全一样,按名字取、没有的写 null,比的时候只比两边都有的。
//
// 再一个模式:只列 clipping 遮罩(验 JSON 里 `end` 的读写 —— 姿势导出里看不到它)——
//   … -- --clips <输出文件> <清单文件>
// 清单和姿势模式一样(.skel / .skel.bytes / .json)。输出一个 JSON 数组,每个骨架一项:读不进来的带 error,读进来的列出
// 每个遮罩(皮肤、所在 slot、键名、end slot 的名字和下标 —— 没有 end slot 的是 null、顶点数)。同一个骨架的 .skel 和 .json 两份应当逐项相同。
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using Spine;

// 有的工程改过自己那份 spine-csharp,Skeleton.cs 里多了一句 using Spine.Unity.AttachmentTools(没用到)—— 给它一个空的命名空间
namespace Spine.Unity.AttachmentTools { }

sealed class NullTextureLoader : TextureLoader {
	public void Load (AtlasPage page, string path) { }
	public void Unload (object texture) { }
}

static class Program {
	static string F (float v) {
		if (float.IsNaN(v) || float.IsInfinity(v)) return "null";
		return v.ToString("R", CultureInfo.InvariantCulture);
	}

	static string Quote (string s) {
		var sb = new StringBuilder("\"");
		foreach (char c in s) {
			if (c == '"' || c == '\\') sb.Append('\\').Append(c);
			else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
			else sb.Append(c);
		}
		return sb.Append('"').ToString();
	}

	static void Pose (StringBuilder sb, Skeleton skeleton) {
		sb.Append('[');
		var bones = skeleton.Bones;
		for (int i = 0; i < bones.Count; i++) {
			Bone b = bones.Items[i];
			if (i > 0) sb.Append(',');
			sb.Append('[').Append(F(b.A)).Append(',').Append(F(b.B)).Append(',').Append(F(b.C)).Append(',').Append(F(b.D)).Append(',')
				.Append(F(b.WorldX)).Append(',').Append(F(b.WorldY)).Append(']');
		}
		sb.Append(']');
	}

	static string FindAtlas (string skel) {
		string dir = Path.GetDirectoryName(skel);
		string name = Path.GetFileName(skel);
		string stem = name.EndsWith(".skel.bytes") ? name.Substring(0, name.Length - ".skel.bytes".Length) : Path.GetFileNameWithoutExtension(name);
		// 转过版本的骨架文件名带版本后缀(xxx_4.1.skel.bytes),图集还是原来那个
		int cut = stem.LastIndexOf('_');
		string bare = cut > 0 && cut + 1 < stem.Length && stem.Length - cut <= 5 && char.IsDigit(stem[cut + 1]) ? stem.Substring(0, cut) : null;
		foreach (string candidate in new[] { stem, bare }) {
			if (candidate == null) continue;
			foreach (string ext in new[] { ".atlas.txt", ".atlas" }) {
				string p = Path.Combine(dir, candidate + ext);
				if (File.Exists(p)) return p;
			}
		}
		return null;
	}

	static string Dump (SkeletonData data, Skeleton skeleton, string source, Skin skin, int maxSamples) {
		// SetSkin(null) 也合法:回到「不套皮肤」,皮肤专属的骨骼 / 约束停用
		skeleton.SetSkin(skin);
		var sb = new StringBuilder();
		sb.Append("{\"source\":").Append(Quote(source)).Append(",\"version\":").Append(Quote(data.Version ?? ""))
			.Append(",\"skin\":").Append(skin == null ? "null" : Quote(skin.Name)).Append(",\"bones\":[");
		for (int i = 0; i < data.Bones.Count; i++) {
			if (i > 0) sb.Append(',');
			sb.Append(Quote(data.Bones.Items[i].Name));
		}
		sb.Append("],\"active\":[");
		for (int i = 0; i < skeleton.Bones.Count; i++) {
			if (i > 0) sb.Append(',');
			sb.Append(skeleton.Bones.Items[i].Active ? '1' : '0');
		}
		sb.Append("],\"setup\":");
		skeleton.SetToSetupPose();
		skeleton.UpdateWorldTransform();
		Pose(sb, skeleton);
		sb.Append(",\"animations\":[");
		for (int a = 0; a < data.Animations.Count; a++) {
			Animation animation = data.Animations.Items[a];
			float duration = animation.Duration;
			int steps = duration <= 0 ? 0 : Math.Min(maxSamples, Math.Max(1, (int)Math.Ceiling(duration * 30)));
			if (a > 0) sb.Append(',');
			sb.Append("{\"name\":").Append(Quote(animation.Name)).Append(",\"duration\":").Append(F(duration)).Append(",\"samples\":[");
			// 整段均分的时刻,各自再配一个最近的 30 fps 整帧时刻(见开头)
			var times = new List<float>();
			for (int s = 0; s <= steps; s++) {
				float even = steps == 0 ? 0 : duration * s / steps;
				if (!times.Contains(even)) times.Add(even);
				float onGrid = (float)(Math.Round(even * 30.0) / 30.0);
				if (onGrid <= duration && !times.Contains(onGrid)) times.Add(onGrid);
			}
			for (int s = 0; s < times.Count; s++) {
				float t = times[s];
				skeleton.SetToSetupPose();
				animation.Apply(skeleton, 0, t, false, null, 1f, MixBlend.Setup, MixDirection.In);
				skeleton.UpdateWorldTransform();
				if (s > 0) sb.Append(',');
				sb.Append("{\"time\":").Append(F(t)).Append(",\"pose\":");
				Pose(sb, skeleton);
				sb.Append('}');
			}
			sb.Append("]}");
		}
		sb.Append("]}\n");
		return sb.ToString();
	}

	// ── 图集模式 ──

	/** 一个值写成 JSON:数字、布尔、字符串、枚举(写名字)、数组 */
	static string Json (object v) {
		if (v == null) return "null";
		if (v is bool) return (bool)v ? "true" : "false";
		if (v is string) return Quote((string)v);
		if (v is Enum) return Quote(v.ToString());
		if (v is Array) {
			var sb = new StringBuilder("[");
			foreach (object item in (Array)v) {
				if (sb.Length > 1) sb.Append(',');
				sb.Append(Json(item));
			}
			return sb.Append(']').ToString();
		}
		if (v is float) return F((float)v);
		if (v is IConvertible) return Convert.ToDouble(v, CultureInfo.InvariantCulture).ToString("R", CultureInfo.InvariantCulture);
		return Quote(v.ToString());
	}

	/** 按名字取公开的字段 / 属性;这个版本的运行时没有就是 null */
	static object Member (object o, string name) {
		if (o == null) return null;
		const BindingFlags flags = BindingFlags.Public | BindingFlags.Instance | BindingFlags.FlattenHierarchy;
		FieldInfo field = o.GetType().GetField(name, flags);
		if (field != null) return field.GetValue(o);
		PropertyInfo property = o.GetType().GetProperty(name, flags);
		return property != null && property.GetIndexParameters().Length == 0 ? property.GetValue(o, null) : null;
	}

	static readonly string[] RegionMembers = {
		"x", "y", "width", "height", "u", "v", "u2", "v2", "offsetX", "offsetY", "originalWidth", "originalHeight",
		"packedWidth", "packedHeight", "rotate", "degrees", "index", "splits", "pads",
	};
	static readonly string[] PageMembers = { "name", "width", "height", "format", "minFilter", "magFilter", "uWrap", "vWrap", "pma" };

	static int DumpAtlases (string[] args) {
		if (args.Length < 3) {
			Console.Error.WriteLine("用法:--atlas <输出文件> <清单文件>");
			return 2;
		}
		var sb = new StringBuilder("[\n");
		int done = 0, failed = 0;
		foreach (string line in File.ReadAllLines(args[2])) {
			string path = line.Trim();
			if (path.Length == 0) continue;
			if (done + failed > 0) sb.Append(",\n");
			sb.Append("{\"source\":").Append(Quote(path.Replace('\\', '/')));
			try {
				var atlas = new Atlas(path, new NullTextureLoader());
				sb.Append(",\"regions\":[");
				int count = 0;
				foreach (AtlasRegion region in atlas) {
					if (count++ > 0) sb.Append(',');
					sb.Append("{\"name\":").Append(Quote(region.name));
					foreach (string member in RegionMembers) sb.Append(",\"").Append(member).Append("\":").Append(Json(Member(region, member)));
					object page = Member(region, "page");
					sb.Append(",\"page\":{");
					for (int i = 0; i < PageMembers.Length; i++) {
						if (i > 0) sb.Append(',');
						sb.Append('"').Append(PageMembers[i]).Append("\":").Append(Json(Member(page, PageMembers[i])));
					}
					sb.Append("}}");
				}
				sb.Append("]}");
				done++;
			} catch (Exception e) {
				sb.Append(",\"error\":").Append(Quote(e.Message)).Append('}');
				failed++;
			}
		}
		sb.Append("\n]\n");
		File.WriteAllText(args[1], sb.ToString(), new UTF8Encoding(false));
		Console.WriteLine("读了 " + done + " 个图集,读不进来 " + failed + " 个 → " + args[1]);
		return 0;
	}

	// ── 遮罩模式 ──

	/** 读一个骨架:.json 走运行时的 JSON 读取器(验我们写出的 JSON 运行时认不认),别的当二进制 */
	static SkeletonData Load (string skel) {
		string atlasPath = FindAtlas(skel);
		if (atlasPath == null) throw new Exception("找不到图集");
		var atlas = new Atlas(atlasPath, new NullTextureLoader());
		if (skel.EndsWith(".json", StringComparison.OrdinalIgnoreCase)) {
			var json = new SkeletonJson(atlas);
			json.Scale = 1;
			return json.ReadSkeletonData(skel);
		}
		var binary = new SkeletonBinary(atlas);
		binary.Scale = 1;
		return binary.ReadSkeletonData(skel);
	}

	static int DumpClips (string[] args) {
		if (args.Length < 3) {
			Console.Error.WriteLine("用法:--clips <输出文件> <清单文件>");
			return 2;
		}
		var sb = new StringBuilder("[\n");
		int done = 0, failed = 0;
		foreach (string line in File.ReadAllLines(args[2])) {
			string skel = line.Trim();
			if (skel.Length == 0) continue;
			if (done + failed > 0) sb.Append(",\n");
			sb.Append("{\"source\":").Append(Quote(skel.Replace('\\', '/')));
			try {
				SkeletonData data = Load(skel);
				sb.Append(",\"version\":").Append(Quote(data.Version ?? "")).Append(",\"slots\":").Append(data.Slots.Count).Append(",\"clips\":[");
				int count = 0;
				var entries = new List<Skin.SkinEntry>();
				foreach (Skin skin in data.Skins) {
					for (int s = 0; s < data.Slots.Count; s++) {
						entries.Clear();
						skin.GetAttachments(s, entries);
						foreach (Skin.SkinEntry entry in entries) {
							var clip = entry.Attachment as ClippingAttachment;
							if (clip == null) continue;
							if (count++ > 0) sb.Append(',');
							SlotData end = clip.EndSlot;
							sb.Append("{\"skin\":").Append(Quote(skin.Name)).Append(",\"slot\":").Append(Quote(data.Slots.Items[s].Name)).Append(",\"slotIndex\":").Append(s)
								.Append(",\"key\":").Append(Quote(entry.Name))
								.Append(",\"end\":").Append(end == null ? "null" : Quote(end.Name)).Append(",\"endIndex\":").Append(end == null ? "null" : end.Index.ToString(CultureInfo.InvariantCulture))
								.Append(",\"vertexCount\":").Append(clip.WorldVerticesLength / 2).Append('}');
						}
					}
				}
				sb.Append("]}");
				done++;
			} catch (Exception e) {
				sb.Append(",\"error\":").Append(Quote(e.GetType().Name + ": " + e.Message)).Append('}');
				failed++;
				Console.Error.WriteLine("✗ " + skel + ":" + e.Message);
			}
		}
		sb.Append("\n]\n");
		File.WriteAllText(args[1], sb.ToString(), new UTF8Encoding(false));
		Console.WriteLine("读了 " + done + " 个骨架,读不进来 " + failed + " 个 → " + args[1]);
		return 0;
	}

	static int Main (string[] args) {
		if (args.Length > 0 && args[0] == "--atlas") return DumpAtlases(args);
		if (args.Length > 0 && args[0] == "--clips") return DumpClips(args);
		if (args.Length < 2) {
			Console.Error.WriteLine("用法:<输出目录> <清单文件> [每条动画最多几个时刻]");
			return 2;
		}
		string outDir = args[0];
		int maxSamples = args.Length > 2 ? int.Parse(args[2], CultureInfo.InvariantCulture) : 24;
		Directory.CreateDirectory(outDir);
		var index = new StringBuilder("[\n");
		int done = 0, failed = 0, files = 0;
		foreach (string line in File.ReadAllLines(args[1])) {
			string skel = line.Trim();
			if (skel.Length == 0) continue;
			try {
				SkeletonData data = Load(skel);
				var skeleton = new Skeleton(data);
				string source = skel.Replace('\\', '/');

				var skins = new List<Skin> { null };
				foreach (Skin s in data.Skins) {
					if (skins.Count >= 3) break;
					if (s.Bones.Count > 0 || s.Constraints.Count > 0) skins.Add(s);
				}
				string hash;
				using (var sha = SHA1.Create()) hash = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(source))).Replace("-", "").Substring(0, 8).ToLowerInvariant();
				string stem = Path.GetFileName(skel).Replace(".skel.bytes", "").Replace(".skel", "").Replace(".json", "");
				for (int k = 0; k < skins.Count; k++) {
					string file = stem + "__" + hash + (k == 0 ? "" : "__skin" + k) + ".json";
					File.WriteAllText(Path.Combine(outDir, file), Dump(data, skeleton, source, skins[k], maxSamples), new UTF8Encoding(false));
					if (files > 0) index.Append(",\n");
					index.Append("  {\"source\":").Append(Quote(source)).Append(",\"skin\":").Append(skins[k] == null ? "null" : Quote(skins[k].Name)).Append(",\"dump\":").Append(Quote(file)).Append('}');
					files++;
				}
				done++;
			} catch (Exception e) {
				failed++;
				Console.Error.WriteLine("✗ " + skel + ":" + e.Message);
			}
		}
		index.Append("\n]\n");
		File.WriteAllText(Path.Combine(outDir, "index.json"), index.ToString(), new UTF8Encoding(false));
		Console.WriteLine("导出 " + done + " 个骨架(" + files + " 份),失败 " + failed + " 个 → " + outDir);
		return failed == 0 ? 0 : 1;
	}
}
