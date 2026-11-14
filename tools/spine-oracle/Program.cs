// 约束求解的标准答案:用**用户自己工程里的** Spine 运行时(spine-csharp)把骨架在各时刻的骨骼世界矩阵导出来,
// 给 src/spine-eval/constraints.ts 当参照(src/spine-eval/constraints.oracle.test.ts)。
//
// 这里只调运行时的公开 API,不包含、也不参考它的源码 —— 约束求解器是自己推导自己写的,运行时只当黑盒答案
// (docs/DECISIONS.md:不复制 / 移植 / 翻译 Spine Runtime 源码)。要有 Spine 授权才能用运行时,所以它不进仓库,
// 编译时从外面指进来;导出的参照数据放 res/spine-oracle/(res/ 不进版本库)。
//
// 用法(3.8 的运行时读 3.8 的骨架,4.1 的读 4.x 的,各编一次):
//   dotnet run --project tools/spine-oracle --artifacts-path <临时目录> -p:SpineCSharp=<…/spine-csharp> -- <输出目录> <清单文件> [每条动画最多几个时刻=24]
// 清单文件一行一个 .skel / .skel.bytes 的路径;图集取同目录同名的 .atlas.txt / .atlas。
// 每个骨架、每套要比的皮肤写一个 JSON:骨骼名、setup 姿势、每条动画若干时刻的姿势(每根骨骼 a b c d worldX worldY),外加 index.json。
// 时刻:整段均分的 N 个(多半落在两帧之间 —— 验求解器,连同曲线求值),各自再配一个最近的 30 fps 整帧时刻
// (验「约束烘成关键帧」:烘出来的键在整帧上和原动画一致,两帧之间是线性插值)。
// 皮肤:不套皮肤导一份;带「皮肤专属的骨骼 / 约束」的皮肤再各导一份(最多两套)—— 这些约束只在套了那套皮肤时生效。
// ⚠️ 没启用的骨骼(皮肤专属、当前皮肤里没有)不会被更新,矩阵是 0 或者上一套皮肤留下的旧值 —— `active` 里标了,比的时候跳过。
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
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

	static int Main (string[] args) {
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
				string atlasPath = FindAtlas(skel);
				if (atlasPath == null) throw new Exception("找不到图集");
				var atlas = new Atlas(atlasPath, new NullTextureLoader());
				var binary = new SkeletonBinary(atlas);
				binary.Scale = 1;
				SkeletonData data = binary.ReadSkeletonData(skel);
				var skeleton = new Skeleton(data);
				string source = skel.Replace('\\', '/');

				var skins = new List<Skin> { null };
				foreach (Skin s in data.Skins) {
					if (skins.Count >= 3) break;
					if (s.Bones.Count > 0 || s.Constraints.Count > 0) skins.Add(s);
				}
				string hash;
				using (var sha = SHA1.Create()) hash = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(source))).Replace("-", "").Substring(0, 8).ToLowerInvariant();
				string stem = Path.GetFileName(skel).Replace(".skel.bytes", "").Replace(".skel", "");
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
