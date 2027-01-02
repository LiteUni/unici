import { array, boolean, ingestPlanBuildSchema, looseObject, optional, record, safeParse, string, union } from "./common-f08be2bc.mjs";
// src/shared/nix-eval.ts
const nixEvalJobSchema = looseObject({
	attr: optional(string()),
	attrPath: optional(union([string(), array(string())])),
	outputName: optional(string()),
	system: optional(string()),
	drvPath: optional(string()),
	outputPath: optional(string()),
	name: optional(string()),
	outputs: optional(record(string(), string())),
	isCached: optional(boolean()),
	cacheStatus: optional(string()),
	constituents: optional(array(string())),
	error: optional(string())
});
function resolveAttrPath(job, hasOutputPath) {
	if (typeof job.attr === "string" && job.attr.length > 0) return job.attr;
	if (typeof job.attrPath === "string" && job.attrPath.length > 0) return job.attrPath;
	if (Array.isArray(job.attrPath) && job.attrPath.length > 0) return job.attrPath.join(".");
	if (hasOutputPath && typeof job.name === "string" && job.name.length > 0) return job.name;
	return "";
}
function convertEvalJob(job, result) {
	const outputPath = typeof job.outputPath === "string" && job.outputPath.length > 0 ? job.outputPath : null;
	const attrPath = resolveAttrPath(job, outputPath !== null);
	if (typeof job.error === "string" && job.error.length > 0) {
		result.errors.push({
			attrPath: attrPath || "<unknown>",
			error: job.error
		});
		return;
	}
	const drvPath = typeof job.drvPath === "string" && job.drvPath.length > 0 ? job.drvPath : outputPath;
	const outputName = typeof job.outputName === "string" && job.outputName.length > 0 ? job.outputName : "out";
	const outputs = job.outputs !== void 0 ? Object.entries(job.outputs).map(([name, outPath]) => ({
		name,
		outPath
	})) : outputPath !== null ? [{
		name: outputName,
		outPath: outputPath
	}] : null;
	if (attrPath.length === 0 || !job.system || !drvPath || !job.name || outputs === null) throw new Error(`Invalid nix-eval-jobs entry for "${attrPath || "<unknown>"}"`);
	const isCached = job.isCached ?? job.cacheStatus === "cached";
	result.builds.push({
		attrPath,
		system: job.system,
		drvPath,
		nixName: job.name,
		isCached,
		priority: 100,
		dependsOnDrvPaths: job.constituents ?? [],
		outputs
	});
}
function parseSingleEvalObject(entry, result) {
	const planParsed = safeParse(ingestPlanBuildSchema, entry);
	if (planParsed.success) {
		result.builds.push(planParsed.output);
		return;
	}
	const jobParsed = safeParse(nixEvalJobSchema, entry);
	if (!jobParsed.success) throw new Error(`Invalid evaluation target entry: ${jobParsed.issues[0]?.message ?? "unexpected shape"}`);
	convertEvalJob(jobParsed.output, result);
}
function mergeBuildsByDrvPath(builds) {
	const merged = /* @__PURE__ */ new Map();
	for (const build of builds) {
		let entry = merged.get(build.drvPath);
		if (!entry) {
			entry = {
				build: {
					...build,
					dependsOnDrvPaths: [],
					outputs: []
				},
				depSet: /* @__PURE__ */ new Set(),
				outputKeys: /* @__PURE__ */ new Set()
			};
			merged.set(build.drvPath, entry);
		} else {
			entry.build.isCached = entry.build.isCached && build.isCached;
			entry.build.priority = Math.min(entry.build.priority, build.priority);
		}
		for (const dep of build.dependsOnDrvPaths) if (dep !== build.drvPath && !entry.depSet.has(dep)) {
			entry.depSet.add(dep);
			entry.build.dependsOnDrvPaths.push(dep);
		}
		for (const output of build.outputs) {
			const key = `${output.name}\0${output.outPath}`;
			if (!entry.outputKeys.has(key)) {
				entry.outputKeys.add(key);
				entry.build.outputs.push(output);
			}
		}
	}
	return [...merged.values()].map((entry) => entry.build);
}
function applyScheduledTargetsOverlay(candidates, scheduled) {
	const scheduledDrvPaths = /* @__PURE__ */ new Set();
	const scheduledOutPaths = /* @__PURE__ */ new Set();
	for (const entry of scheduled) {
		scheduledDrvPaths.add(entry.drvPath);
		for (const output of entry.outputs) scheduledOutPaths.add(output.outPath);
	}
	const seenDrvPaths = /* @__PURE__ */ new Set();
	const seenOutPaths = /* @__PURE__ */ new Set();
	const result = [];
	for (const candidate of candidates) {
		seenDrvPaths.add(candidate.drvPath);
		let isScheduled = scheduledDrvPaths.has(candidate.drvPath);
		for (const output of candidate.outputs) {
			seenOutPaths.add(output.outPath);
			if (scheduledOutPaths.has(output.outPath)) isScheduled = true;
		}
		result.push({
			...candidate,
			isCached: !isScheduled
		});
	}
	for (const entry of scheduled) {
		if (seenDrvPaths.has(entry.drvPath) || entry.outputs.some((output) => seenOutPaths.has(output.outPath))) continue;
		seenDrvPaths.add(entry.drvPath);
		for (const output of entry.outputs) seenOutPaths.add(output.outPath);
		result.push({
			...entry,
			isCached: false
		});
	}
	return result;
}
function parseNixEvalJobsOutput(raw) {
	const trimmed = raw.trim();
	const result = {
		builds: [],
		errors: []
	};
	if (trimmed.length === 0) return result;
	if (trimmed.startsWith("[")) {
		const decoded = JSON.parse(trimmed);
		if (!Array.isArray(decoded)) throw new Error("Expected JSON array for evaluation targets");
		for (const entry of decoded) parseSingleEvalObject(entry, result);
	} else for (const line of trimmed.split("\n")) {
		const lineTrimmed = line.trim();
		if (lineTrimmed.length === 0) continue;
		parseSingleEvalObject(JSON.parse(lineTrimmed), result);
	}
	return {
		builds: mergeBuildsByDrvPath(result.builds),
		errors: result.errors
	};
}
export { applyScheduledTargetsOverlay, parseNixEvalJobsOutput };
