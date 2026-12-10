import { defineConfig } from "tsdown";

export default defineConfig({
	entry: ["src/index.ts"],
	format: "cjs",
	platform: "node",
	target: "node24",
	outDir: "dist",
	clean: true,
	dts: true,
	fixedExtension: true,
	outputOptions: { comments: false },
	copy: { from: "src/index.esm.js", rename: "index.js" },
});
