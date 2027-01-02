import { appendFile, readFile, rename, writeFile } from "node:fs/promises";
const DEFAULT_CONFIG = {
	lang: void 0,
	message: void 0,
	abortEarly: void 0,
	abortPipeEarly: void 0
};
/**
* Returns the global configuration.
*
* @param config The config to merge.
*
* @returns The configuration.
*/
/* @__NO_SIDE_EFFECTS__ */
function getGlobalConfig(config$1) {
	if (!config$1) return DEFAULT_CONFIG;
	return {
		lang: config$1?.lang ?? void 0,
		message: config$1?.message,
		abortEarly: config$1?.abortEarly ?? void 0,
		abortPipeEarly: config$1?.abortPipeEarly ?? void 0
	};
}
/**
* Stringifies an unknown input to a literal or type string.
*
* @param input The unknown input.
*
* @returns A literal or type string.
*
* @internal
*/
/* @__NO_SIDE_EFFECTS__ */
function _stringify(input) {
	const type = typeof input;
	if (type === "string") return `"${input}"`;
	if (type === "number" || type === "bigint" || type === "boolean") return `${input}`;
	if (type === "object" || type === "function") return (input && Object.getPrototypeOf(input)?.constructor?.name) ?? "null";
	return type;
}
/**
* Adds an issue to the dataset.
*
* @param context The issue context.
* @param label The issue label.
* @param dataset The input dataset.
* @param config The configuration.
* @param other The optional props.
*
* @internal
*/
function _addIssue(context, label, dataset, config$1, other) {
	const input = other && "input" in other ? other.input : dataset.value;
	const expected = other?.expected ?? context.expects ?? null;
	const received = other?.received ?? /* @__PURE__ */ _stringify(input);
	const issue = {
		kind: context.kind,
		type: context.type,
		input,
		expected,
		received,
		message: `Invalid ${label}: ${expected ? `Expected ${expected} but r` : "R"}eceived ${received}`,
		requirement: context.requirement,
		path: other?.path,
		issues: other?.issues,
		lang: config$1.lang,
		abortEarly: config$1.abortEarly,
		abortPipeEarly: config$1.abortPipeEarly
	};
	const isSchema = context.kind === "schema";
	const message$1 = other?.message ?? context.message ?? (context.reference, issue.lang, void 0) ?? (isSchema ? (issue.lang, void 0) : null) ?? config$1.message ?? (issue.lang, void 0);
	if (message$1 !== void 0) issue.message = typeof message$1 === "function" ? message$1(issue) : message$1;
	if (isSchema) dataset.typed = false;
	if (dataset.issues) dataset.issues.push(issue);
	else dataset.issues = [issue];
}
/**
* Compares two values using the SameValueZero algorithm, which treats `NaN`
* as equal to itself unlike `===`.
*
* @param value1 The first value.
* @param value2 The second value.
*
* @returns Whether the values are equal.
*
* @internal
*/
/* @__NO_SIDE_EFFECTS__ */
function _isSameValueZero(value1, value2) {
	return value1 === value2 || Number.isNaN(value1) && Number.isNaN(value2);
}
/**
* Disallows inherited object properties and prevents object prototype
* pollution by disallowing certain keys.
*
* @param object The object to check.
* @param key The key to check.
*
* @returns Whether the key is allowed.
*
* @internal
*/
/* @__NO_SIDE_EFFECTS__ */
function _isValidObjectKey(object$1, key) {
	return Object.prototype.hasOwnProperty.call(object$1, key) && key !== "__proto__" && key !== "prototype" && key !== "constructor";
}
/**
* Joins multiple `expects` values with the given separator.
*
* @param values The `expects` values.
* @param separator The separator.
*
* @returns The joined `expects` property.
*
* @internal
*/
/* @__NO_SIDE_EFFECTS__ */
function _joinExpects(values$1, separator) {
	const list = [...new Set(values$1)];
	if (list.length > 1) return `(${list.join(` ${separator} `)})`;
	return list[0] ?? "never";
}
/**
* Eagerly creates and attaches the Standard Schema properties of a schema.
*
* Hint: The contextual `this` type includes the standard properties that are
* attached before the schema is returned.
*
* @param schema The schema to attach standard properties to.
*
* @returns The schema with standard properties attached.
*
* @internal
*/
function _standardSchema(schema) {
	schema["~standard"] = {
		version: 1,
		vendor: "valibot",
		validate: (value$1) => schema["~run"]({ value: value$1 }, /* @__PURE__ */ getGlobalConfig())
	};
	return schema;
}
/**
* A Valibot error with useful information.
*/
var ValiError = class extends Error {
	/**
	* Creates a Valibot error with useful information.
	*
	* @param issues The error issues.
	*/
	constructor(issues) {
		super(issues[0].message);
		this.name = "ValiError";
		this.issues = issues;
	}
};
/* @__NO_SIDE_EFFECTS__ */
function minLength(requirement, message$1) {
	return {
		kind: "validation",
		type: "min_length",
		reference: minLength,
		async: false,
		expects: `>=${requirement}`,
		requirement,
		message: message$1,
		"~run"(dataset, config$1) {
			if (dataset.typed && dataset.value.length < this.requirement) _addIssue(this, "length", dataset, config$1, { received: `${dataset.value.length}` });
			return dataset;
		}
	};
}
const ABORT_EARLY_CONFIG = { abortEarly: true };
/**
* Returns the fallback value of the schema.
*
* @param schema The schema to get it from.
* @param dataset The output dataset if available.
* @param config The config if available.
*
* @returns The fallback value.
*/
/* @__NO_SIDE_EFFECTS__ */
function getFallback(schema, dataset, config$1) {
	return typeof schema.fallback === "function" ? schema.fallback(dataset, config$1) : schema.fallback;
}
/**
* Returns the default value of the schema.
*
* @param schema The schema to get it from.
* @param dataset The input dataset if available.
* @param config The config if available.
*
* @returns The default value.
*/
/* @__NO_SIDE_EFFECTS__ */
function getDefault(schema, dataset, config$1) {
	return typeof schema.default === "function" ? schema.default(dataset, config$1) : schema.default;
}
/* @__NO_SIDE_EFFECTS__ */
function array(item, message$1) {
	return _standardSchema({
		kind: "schema",
		type: "array",
		reference: array,
		expects: "Array",
		async: false,
		item,
		message: message$1,
		"~run"(dataset, config$1) {
			const input = dataset.value;
			if (Array.isArray(input)) {
				dataset.typed = true;
				dataset.value = [];
				for (let key = 0; key < input.length; key++) {
					const value$1 = input[key];
					const itemDataset = this.item["~run"]({ value: value$1 }, config$1);
					if (itemDataset.issues) {
						const pathItem = {
							type: "array",
							origin: "value",
							input,
							key,
							value: value$1
						};
						for (const issue of itemDataset.issues) {
							if (issue.path) issue.path.unshift(pathItem);
							else issue.path = [pathItem];
							dataset.issues?.push(issue);
						}
						if (!dataset.issues) dataset.issues = itemDataset.issues;
						if (config$1.abortEarly) {
							dataset.typed = false;
							break;
						}
					}
					if (!itemDataset.typed) dataset.typed = false;
					dataset.value.push(itemDataset.value);
				}
			} else _addIssue(this, "type", dataset, config$1);
			return dataset;
		}
	});
}
/* @__NO_SIDE_EFFECTS__ */
function boolean(message$1) {
	return _standardSchema({
		kind: "schema",
		type: "boolean",
		reference: boolean,
		expects: "boolean",
		async: false,
		message: message$1,
		"~run"(dataset, config$1) {
			if (typeof dataset.value === "boolean") dataset.typed = true;
			else _addIssue(this, "type", dataset, config$1);
			return dataset;
		}
	});
}
/* @__NO_SIDE_EFFECTS__ */
function literal(literal_, message$1) {
	return _standardSchema({
		kind: "schema",
		type: "literal",
		reference: literal,
		expects: /* @__PURE__ */ _stringify(literal_),
		async: false,
		literal: literal_,
		message: message$1,
		"~run"(dataset, config$1) {
			if (/* @__PURE__ */ _isSameValueZero(dataset.value, this.literal)) dataset.typed = true;
			else _addIssue(this, "type", dataset, config$1);
			return dataset;
		}
	});
}
/* @__NO_SIDE_EFFECTS__ */
function looseObject(entries$1, message$1) {
	return _standardSchema({
		kind: "schema",
		type: "loose_object",
		reference: looseObject,
		expects: "Object",
		async: false,
		entries: entries$1,
		message: message$1,
		"~run"(dataset, config$1) {
			const input = dataset.value;
			if (input && typeof input === "object") {
				dataset.typed = true;
				dataset.value = {};
				for (const key in this.entries) {
					const valueSchema = this.entries[key];
					const isKeyPresent = key in input;
					if (isKeyPresent || (valueSchema.type === "exact_optional" || valueSchema.type === "optional" || valueSchema.type === "nullish") && valueSchema.default !== void 0) {
						const value$1 = isKeyPresent ? input[key] : /* @__PURE__ */ getDefault(valueSchema);
						const valueDataset = valueSchema["~run"]({ value: value$1 }, config$1);
						if (valueDataset.issues) {
							const pathItem = {
								type: "object",
								origin: "value",
								input,
								key,
								value: value$1
							};
							for (const issue of valueDataset.issues) {
								if (issue.path) issue.path.unshift(pathItem);
								else issue.path = [pathItem];
								dataset.issues?.push(issue);
							}
							if (!dataset.issues) dataset.issues = valueDataset.issues;
							if (config$1.abortEarly) {
								dataset.typed = false;
								break;
							}
						}
						if (!valueDataset.typed) dataset.typed = false;
						dataset.value[key] = valueDataset.value;
					} else if (valueSchema.fallback !== void 0) dataset.value[key] = /* @__PURE__ */ getFallback(valueSchema);
					else if (valueSchema.type !== "exact_optional" && valueSchema.type !== "optional" && valueSchema.type !== "nullish") {
						_addIssue(this, "key", dataset, config$1, {
							input: void 0,
							expected: `"${key}"`,
							path: [{
								type: "object",
								origin: "key",
								input,
								key,
								value: input[key]
							}]
						});
						if (config$1.abortEarly) break;
					}
				}
				if (!dataset.issues || !config$1.abortEarly) {
					for (const key in input) if (/* @__PURE__ */ _isValidObjectKey(input, key) && !Object.prototype.hasOwnProperty.call(this.entries, key)) dataset.value[key] = input[key];
				}
			} else _addIssue(this, "type", dataset, config$1);
			return dataset;
		}
	});
}
/* @__NO_SIDE_EFFECTS__ */
function null_(message$1) {
	return _standardSchema({
		kind: "schema",
		type: "null",
		reference: null_,
		expects: "null",
		async: false,
		message: message$1,
		"~run"(dataset, config$1) {
			if (dataset.value === null) dataset.typed = true;
			else _addIssue(this, "type", dataset, config$1);
			return dataset;
		}
	});
}
/* @__NO_SIDE_EFFECTS__ */
function nullable(wrapped, default_) {
	return _standardSchema({
		kind: "schema",
		type: "nullable",
		reference: nullable,
		expects: `(${wrapped.expects} | null)`,
		async: false,
		wrapped,
		default: default_,
		"~run"(dataset, config$1) {
			if (dataset.value === null) {
				if (this.default !== void 0) dataset.value = /* @__PURE__ */ getDefault(this, dataset, config$1);
				if (dataset.value === null) {
					dataset.typed = true;
					return dataset;
				}
			}
			return this.wrapped["~run"](dataset, config$1);
		}
	});
}
/* @__NO_SIDE_EFFECTS__ */
function number(message$1) {
	return _standardSchema({
		kind: "schema",
		type: "number",
		reference: number,
		expects: "number",
		async: false,
		message: message$1,
		"~run"(dataset, config$1) {
			if (typeof dataset.value === "number" && !isNaN(dataset.value)) dataset.typed = true;
			else _addIssue(this, "type", dataset, config$1);
			return dataset;
		}
	});
}
/* @__NO_SIDE_EFFECTS__ */
function object(entries$1, message$1) {
	return _standardSchema({
		kind: "schema",
		type: "object",
		reference: object,
		expects: "Object",
		async: false,
		entries: entries$1,
		message: message$1,
		"~run"(dataset, config$1) {
			const input = dataset.value;
			if (input && typeof input === "object") {
				dataset.typed = true;
				dataset.value = {};
				for (const key in this.entries) {
					const valueSchema = this.entries[key];
					const isKeyPresent = key in input;
					if (isKeyPresent || (valueSchema.type === "exact_optional" || valueSchema.type === "optional" || valueSchema.type === "nullish") && valueSchema.default !== void 0) {
						const value$1 = isKeyPresent ? input[key] : /* @__PURE__ */ getDefault(valueSchema);
						const valueDataset = valueSchema["~run"]({ value: value$1 }, config$1);
						if (valueDataset.issues) {
							const pathItem = {
								type: "object",
								origin: "value",
								input,
								key,
								value: value$1
							};
							for (const issue of valueDataset.issues) {
								if (issue.path) issue.path.unshift(pathItem);
								else issue.path = [pathItem];
								dataset.issues?.push(issue);
							}
							if (!dataset.issues) dataset.issues = valueDataset.issues;
							if (config$1.abortEarly) {
								dataset.typed = false;
								break;
							}
						}
						if (!valueDataset.typed) dataset.typed = false;
						dataset.value[key] = valueDataset.value;
					} else if (valueSchema.fallback !== void 0) dataset.value[key] = /* @__PURE__ */ getFallback(valueSchema);
					else if (valueSchema.type !== "exact_optional" && valueSchema.type !== "optional" && valueSchema.type !== "nullish") {
						_addIssue(this, "key", dataset, config$1, {
							input: void 0,
							expected: `"${key}"`,
							path: [{
								type: "object",
								origin: "key",
								input,
								key,
								value: input[key]
							}]
						});
						if (config$1.abortEarly) break;
					}
				}
			} else _addIssue(this, "type", dataset, config$1);
			return dataset;
		}
	});
}
/* @__NO_SIDE_EFFECTS__ */
function optional(wrapped, default_) {
	return _standardSchema({
		kind: "schema",
		type: "optional",
		reference: optional,
		expects: `(${wrapped.expects} | undefined)`,
		async: false,
		wrapped,
		default: default_,
		"~run"(dataset, config$1) {
			if (dataset.value === void 0) {
				if (this.default !== void 0) dataset.value = /* @__PURE__ */ getDefault(this, dataset, config$1);
				if (dataset.value === void 0) {
					dataset.typed = true;
					return dataset;
				}
			}
			return this.wrapped["~run"](dataset, config$1);
		}
	});
}
/* @__NO_SIDE_EFFECTS__ */
function picklist(options, message$1) {
	return _standardSchema({
		kind: "schema",
		type: "picklist",
		reference: picklist,
		expects: /* @__PURE__ */ _joinExpects(options.map(_stringify), "|"),
		async: false,
		options,
		message: message$1,
		"~run"(dataset, config$1) {
			if (this.options.includes(dataset.value)) dataset.typed = true;
			else _addIssue(this, "type", dataset, config$1);
			return dataset;
		}
	});
}
/* @__NO_SIDE_EFFECTS__ */
function record(key, value$1, message$1) {
	return _standardSchema({
		kind: "schema",
		type: "record",
		reference: record,
		expects: "Object",
		async: false,
		key,
		value: value$1,
		message: message$1,
		"~run"(dataset, config$1) {
			const input = dataset.value;
			if (input && typeof input === "object") {
				dataset.typed = true;
				dataset.value = {};
				for (const entryKey in input) if (/* @__PURE__ */ _isValidObjectKey(input, entryKey)) {
					const entryValue = input[entryKey];
					const keyDataset = this.key["~run"]({ value: entryKey }, config$1);
					if (keyDataset.issues) {
						const pathItem = {
							type: "object",
							origin: "key",
							input,
							key: entryKey,
							value: entryValue
						};
						for (const issue of keyDataset.issues) {
							issue.path = [pathItem];
							dataset.issues?.push(issue);
						}
						if (!dataset.issues) dataset.issues = keyDataset.issues;
						if (config$1.abortEarly) {
							dataset.typed = false;
							break;
						}
					}
					const valueDataset = this.value["~run"]({ value: entryValue }, config$1);
					if (valueDataset.issues) {
						const pathItem = {
							type: "object",
							origin: "value",
							input,
							key: entryKey,
							value: entryValue
						};
						for (const issue of valueDataset.issues) {
							if (issue.path) issue.path.unshift(pathItem);
							else issue.path = [pathItem];
							dataset.issues?.push(issue);
						}
						if (!dataset.issues) dataset.issues = valueDataset.issues;
						if (config$1.abortEarly) {
							dataset.typed = false;
							break;
						}
					}
					if (!keyDataset.typed || !valueDataset.typed) dataset.typed = false;
					if (keyDataset.typed) dataset.value[keyDataset.value] = valueDataset.value;
				}
			} else _addIssue(this, "type", dataset, config$1);
			return dataset;
		}
	});
}
/* @__NO_SIDE_EFFECTS__ */
function string(message$1) {
	return _standardSchema({
		kind: "schema",
		type: "string",
		reference: string,
		expects: "string",
		async: false,
		message: message$1,
		"~run"(dataset, config$1) {
			if (typeof dataset.value === "string") dataset.typed = true;
			else _addIssue(this, "type", dataset, config$1);
			return dataset;
		}
	});
}
/**
* Returns the sub issues of the provided datasets for the union issue.
*
* @param datasets The datasets.
*
* @returns The sub issues.
*
* @internal
*/
/* @__NO_SIDE_EFFECTS__ */
function _subIssues(datasets) {
	let issues;
	if (datasets) for (const dataset of datasets) if (issues) for (const issue of dataset.issues) issues.push(issue);
	else issues = dataset.issues;
	return issues;
}
/* @__NO_SIDE_EFFECTS__ */
function union(options, message$1) {
	return _standardSchema({
		kind: "schema",
		type: "union",
		reference: union,
		expects: /* @__PURE__ */ _joinExpects(options.map((option) => option.expects), "|"),
		async: false,
		options,
		message: message$1,
		"~run"(dataset, config$1) {
			let validDataset;
			let typedDatasets;
			let untypedDatasets;
			for (const schema of this.options) {
				const optionDataset = schema["~run"]({ value: dataset.value }, config$1);
				if (optionDataset.typed) if (optionDataset.issues) if (typedDatasets) typedDatasets.push(optionDataset);
				else typedDatasets = [optionDataset];
				else {
					validDataset = optionDataset;
					break;
				}
				else if (untypedDatasets) untypedDatasets.push(optionDataset);
				else untypedDatasets = [optionDataset];
			}
			if (validDataset) return validDataset;
			if (typedDatasets) {
				if (typedDatasets.length === 1) return typedDatasets[0];
				_addIssue(this, "type", dataset, config$1, { issues: /* @__PURE__ */ _subIssues(typedDatasets) });
				dataset.typed = true;
			} else if (untypedDatasets?.length === 1) return untypedDatasets[0];
			else _addIssue(this, "type", dataset, config$1, { issues: /* @__PURE__ */ _subIssues(untypedDatasets) });
			return dataset;
		}
	});
}
/* @__NO_SIDE_EFFECTS__ */
function variant(key, options, message$1) {
	return _standardSchema({
		kind: "schema",
		type: "variant",
		reference: variant,
		expects: "Object",
		async: false,
		key,
		options,
		message: message$1,
		"~run"(dataset, config$1) {
			const input = dataset.value;
			if (input && typeof input === "object") {
				let outputDataset;
				let maxDiscriminatorPriority = 0;
				let invalidDiscriminatorKey = this.key;
				let expectedDiscriminators = [];
				const parseOptions = (variant$1, allKeys) => {
					for (const schema of variant$1.options) {
						if (schema.type === "variant") parseOptions(schema, new Set(allKeys).add(schema.key));
						else {
							let keysAreValid = true;
							let currentPriority = 0;
							for (const currentKey of allKeys) {
								const discriminatorSchema = schema.entries[currentKey];
								if (currentKey in input ? discriminatorSchema["~run"]({
									typed: false,
									value: input[currentKey]
								}, ABORT_EARLY_CONFIG).issues : discriminatorSchema.type !== "exact_optional" && discriminatorSchema.type !== "optional" && discriminatorSchema.type !== "nullish") {
									keysAreValid = false;
									if (invalidDiscriminatorKey !== currentKey && (maxDiscriminatorPriority < currentPriority || maxDiscriminatorPriority === currentPriority && currentKey in input && !(invalidDiscriminatorKey in input))) {
										maxDiscriminatorPriority = currentPriority;
										invalidDiscriminatorKey = currentKey;
										expectedDiscriminators = [];
									}
									if (invalidDiscriminatorKey === currentKey) expectedDiscriminators.push(schema.entries[currentKey].expects);
									break;
								}
								currentPriority++;
							}
							if (keysAreValid) {
								const optionDataset = schema["~run"]({ value: input }, config$1);
								if (!outputDataset || !outputDataset.typed && optionDataset.typed) outputDataset = optionDataset;
							}
						}
						if (outputDataset && !outputDataset.issues) break;
					}
				};
				parseOptions(this, /* @__PURE__ */ new Set([this.key]));
				if (outputDataset) return outputDataset;
				_addIssue(this, "type", dataset, config$1, {
					input: input[invalidDiscriminatorKey],
					expected: /* @__PURE__ */ _joinExpects(expectedDiscriminators, "|"),
					path: [{
						type: "object",
						origin: "value",
						input,
						key: invalidDiscriminatorKey,
						value: input[invalidDiscriminatorKey]
					}]
				});
			} else _addIssue(this, "type", dataset, config$1);
			return dataset;
		}
	});
}
/**
* Parses an unknown input based on a schema.
*
* @param schema The schema to be used.
* @param input The input to be parsed.
* @param config The parse configuration.
*
* @returns The parsed input.
*/
function parse(schema, input, config$1) {
	const dataset = schema["~run"]({ value: input }, /* @__PURE__ */ getGlobalConfig(config$1));
	if (dataset.issues) throw new ValiError(dataset.issues);
	return dataset.value;
}
/* @__NO_SIDE_EFFECTS__ */
function pipe(...pipe$1) {
	return _standardSchema({
		...pipe$1[0],
		pipe: pipe$1,
		"~run"(dataset, config$1) {
			for (const item of pipe$1) if (item.kind !== "metadata") {
				if (dataset.issues && (item.kind === "schema" || item.kind === "transformation")) {
					dataset.typed = false;
					break;
				}
				if (!dataset.issues || !config$1.abortEarly && !config$1.abortPipeEarly) dataset = item["~run"](dataset, config$1);
			}
			return dataset;
		}
	});
}
/**
* Parses an unknown input based on a schema.
*
* @param schema The schema to be used.
* @param input The input to be parsed.
* @param config The parse configuration.
*
* @returns The parse result.
*/
/* @__NO_SIDE_EFFECTS__ */
function safeParse(schema, input, config$1) {
	const dataset = schema["~run"]({ value: input }, /* @__PURE__ */ getGlobalConfig(config$1));
	return {
		typed: dataset.typed,
		success: !dataset.issues,
		output: dataset.value,
		issues: dataset.issues
	};
}
const trustTierSchema = /* @__PURE__ */ picklist(["trusted_only", "ephemeral_sandboxed"]);
const ingestPlanBuildSchema = /* @__PURE__ */ object({
	attrPath: /* @__PURE__ */ pipe(/* @__PURE__ */ string(), /* @__PURE__ */ minLength(1)),
	system: /* @__PURE__ */ pipe(/* @__PURE__ */ string(), /* @__PURE__ */ minLength(1)),
	drvPath: /* @__PURE__ */ pipe(/* @__PURE__ */ string(), /* @__PURE__ */ minLength(1)),
	nixName: /* @__PURE__ */ pipe(/* @__PURE__ */ string(), /* @__PURE__ */ minLength(1)),
	isCached: /* @__PURE__ */ optional(/* @__PURE__ */ boolean(), false),
	priority: /* @__PURE__ */ optional(/* @__PURE__ */ number(), 100),
	dependsOnDrvPaths: /* @__PURE__ */ optional(/* @__PURE__ */ array(/* @__PURE__ */ string()), []),
	outputs: /* @__PURE__ */ array(/* @__PURE__ */ object({
		name: /* @__PURE__ */ pipe(/* @__PURE__ */ string(), /* @__PURE__ */ minLength(1)),
		outPath: /* @__PURE__ */ pipe(/* @__PURE__ */ string(), /* @__PURE__ */ minLength(1)),
		narHash: /* @__PURE__ */ optional(/* @__PURE__ */ nullable(/* @__PURE__ */ string())),
		narSize: /* @__PURE__ */ optional(/* @__PURE__ */ nullable(/* @__PURE__ */ number()))
	}))
});
new TextEncoder();
new TextDecoder();
// packages/shared/src/nix/eval.ts
const nixEvalJobSchema = /* @__PURE__ */ looseObject({
	attr: /* @__PURE__ */ optional(/* @__PURE__ */ string()),
	attrPath: /* @__PURE__ */ optional(/* @__PURE__ */ union([/* @__PURE__ */ string(), /* @__PURE__ */ array(/* @__PURE__ */ string())])),
	outputName: /* @__PURE__ */ optional(/* @__PURE__ */ string()),
	system: /* @__PURE__ */ optional(/* @__PURE__ */ string()),
	drvPath: /* @__PURE__ */ optional(/* @__PURE__ */ string()),
	outputPath: /* @__PURE__ */ optional(/* @__PURE__ */ string()),
	name: /* @__PURE__ */ optional(/* @__PURE__ */ string()),
	outputs: /* @__PURE__ */ optional(/* @__PURE__ */ record(/* @__PURE__ */ string(), /* @__PURE__ */ string())),
	isCached: /* @__PURE__ */ optional(/* @__PURE__ */ boolean()),
	cacheStatus: /* @__PURE__ */ optional(/* @__PURE__ */ string()),
	constituents: /* @__PURE__ */ optional(/* @__PURE__ */ array(/* @__PURE__ */ string())),
	error: /* @__PURE__ */ optional(/* @__PURE__ */ string())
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
	const planParsed = /* @__PURE__ */ safeParse(ingestPlanBuildSchema, entry);
	if (planParsed.success) {
		result.builds.push(planParsed.output);
		return;
	}
	const jobParsed = /* @__PURE__ */ safeParse(nixEvalJobSchema, entry);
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
// packages/shared/src/nix/log.ts
const nixPrefix = "@nix ";
const nixFieldSchema = /* @__PURE__ */ union([
	/* @__PURE__ */ string(),
	/* @__PURE__ */ number(),
	/* @__PURE__ */ boolean(),
	/* @__PURE__ */ null_()
]);
const nixInternalEventSchema = /* @__PURE__ */ variant("action", [
	/* @__PURE__ */ object({
		action: /* @__PURE__ */ literal("start"),
		id: /* @__PURE__ */ number(),
		level: /* @__PURE__ */ optional(/* @__PURE__ */ number()),
		parent: /* @__PURE__ */ optional(/* @__PURE__ */ number()),
		text: /* @__PURE__ */ optional(/* @__PURE__ */ string()),
		type: /* @__PURE__ */ number(),
		fields: /* @__PURE__ */ optional(/* @__PURE__ */ array(nixFieldSchema), [])
	}),
	/* @__PURE__ */ object({
		action: /* @__PURE__ */ literal("stop"),
		id: /* @__PURE__ */ number()
	}),
	/* @__PURE__ */ object({
		action: /* @__PURE__ */ literal("result"),
		id: /* @__PURE__ */ number(),
		type: /* @__PURE__ */ number(),
		fields: /* @__PURE__ */ optional(/* @__PURE__ */ array(nixFieldSchema), [])
	}),
	/* @__PURE__ */ object({
		action: /* @__PURE__ */ literal("msg"),
		level: /* @__PURE__ */ number(),
		msg: /* @__PURE__ */ string()
	})
]);
const resultTypeBuildLogLine = 101;
const resultTypeSetPhase = 105;
const resultTypePostBuildLogLine = 108;
function parseNixLogLine(line) {
	if (!line.startsWith(nixPrefix)) return {
		kind: "text",
		text: line
	};
	const payload = line.slice(5).trim();
	let decoded;
	try {
		decoded = JSON.parse(payload);
	} catch (error) {
		return {
			kind: "invalid",
			raw: line,
			error: error instanceof Error ? error.message : "invalid JSON"
		};
	}
	const parsed = /* @__PURE__ */ safeParse(nixInternalEventSchema, decoded);
	if (!parsed.success) return {
		kind: "invalid",
		raw: line,
		error: parsed.issues[0]?.message ?? "invalid @nix event shape"
	};
	return {
		kind: "event",
		event: parsed.output
	};
}
function renderNixLogEvent(event) {
	switch (event.action) {
		case "msg": return event.msg;
		case "start":
			if (event.text && event.text.length > 0) return event.text;
			return "";
		case "stop": return "";
		case "result":
			if (event.type === resultTypeBuildLogLine || event.type === resultTypePostBuildLogLine) return typeof event.fields[0] === "string" ? event.fields[0] : "";
			if (event.type === resultTypeSetPhase && typeof event.fields[0] === "string") return `phase: ${event.fields[0]}`;
			return "";
	}
}
const oomPatterns = [
	"failed due to signal 9",
	"killed by signal 9",
	"oom-killer",
	"out of memory",
	"cannot allocate memory"
];
const enospcPatterns = [
	"no space left on device",
	"enospc",
	"disk quota exceeded"
];
const substituterPatterns = [
	"substituter",
	"subster",
	"binary cache",
	"unable to download",
	"error: cannot download",
	"ssl connect error",
	"connection reset by peer",
	"narinfo",
	"could not resolve host",
	"timed out waiting for response"
];
const drvFailedPatterns = ["failed with exit code", "build failed"];
function classifyNixFailure(logText, exitCode) {
	const normalized = logText.toLowerCase();
	for (const pattern of oomPatterns) if (normalized.includes(pattern)) return "oom";
	for (const pattern of enospcPatterns) if (normalized.includes(pattern)) return "enospc";
	for (const pattern of substituterPatterns) if (normalized.includes(pattern)) return "substituter_error";
	for (const pattern of drvFailedPatterns) if (normalized.includes(pattern)) return "drv_failed";
	if (typeof exitCode === "number" && exitCode !== 0) return "drv_failed";
	return null;
}
new TextDecoder();
function parseContentLength(headerValue) {
	if (!headerValue) return null;
	const trimmed = headerValue.trim();
	if (trimmed.length === 0) return null;
	for (let i = 0; i < trimmed.length; i += 1) {
		const code = trimmed.charCodeAt(i);
		if (code < 48 || code > 57) return null;
	}
	const parsed = Number(trimmed);
	return Number.isSafeInteger(parsed) ? parsed : null;
}
async function readBoundedBytes(source, maxBytes, label = "request body") {
	const declaredLength = parseContentLength(source.headers.get("content-length"));
	if (declaredLength !== null && declaredLength > maxBytes) return {
		ok: false,
		status: 413,
		error: `${label} exceeds limit of ${maxBytes} bytes`
	};
	if (source.body === null) {
		const buffer = await source.arrayBuffer();
		if (buffer.byteLength > maxBytes) return {
			ok: false,
			status: 413,
			error: `${label} exceeds limit of ${maxBytes} bytes`
		};
		return {
			ok: true,
			value: new Uint8Array(buffer)
		};
	}
	const reader = source.body.getReader();
	const chunks = [];
	let totalBytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				await reader.cancel();
				return {
					ok: false,
					status: 413,
					error: `${label} exceeds limit of ${maxBytes} bytes`
				};
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const combined = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return {
		ok: true,
		value: combined
	};
}
// packages/shared/src/client/reporter.ts
const maxLogChunkBytes = 65536;
const textEncoder = new TextEncoder();
function normalizeHttpUrl(rawUrl, label = "server URL") {
	let parsed;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error(`Invalid ${label}: ${rawUrl}`);
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error(`${label} must use http or https protocol`);
	if (parsed.username.length > 0 || parsed.password.length > 0) throw new Error(`${label} must not contain embedded credentials`);
	const normalized = parsed.toString();
	return parsed.search.length === 0 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}
function utf8ByteLength(text) {
	return textEncoder.encode(text).byteLength;
}
function splitIntoUtf8Chunks(text, maxBytes = maxLogChunkBytes) {
	if (text.length === 0) return [];
	if (utf8ByteLength(text) <= maxBytes) return [text];
	const chunks = [];
	let current = "";
	let currentBytes = 0;
	for (const char of text) {
		const charBytes = utf8ByteLength(char);
		if (currentBytes + charBytes > maxBytes && current.length > 0) {
			chunks.push(current);
			current = "";
			currentBytes = 0;
		}
		current += char;
		currentBytes += charBytes;
	}
	if (current.length > 0) chunks.push(current);
	return chunks;
}
function defaultSleep(ms) {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}
function isRetryableStatus(status) {
	return status === 429 || status >= 500;
}
async function postJsonWithRetry(params) {
	const fetchImpl = params.fetchImpl ?? fetch;
	const maxRetries = params.maxRetries ?? 3;
	const retryBaseDelayMs = params.retryBaseDelayMs ?? 250;
	const sleep = params.sleep ?? defaultSleep;
	const headers = {
		"content-type": "application/json",
		accept: "application/json"
	};
	if (params.bearerToken !== void 0) headers.authorization = `Bearer ${params.bearerToken}`;
	const payload = JSON.stringify(params.body);
	let lastError;
	for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
		try {
			const response = await fetchImpl(params.url, {
				method: "POST",
				headers,
				body: payload
			});
			if (response.ok || !isRetryableStatus(response.status) || attempt === maxRetries) return response;
			lastError = /* @__PURE__ */ new Error(`POST ${params.url} failed with HTTP ${response.status}`);
		} catch (error) {
			if (attempt === maxRetries) throw error;
			lastError = error;
		}
		await sleep(retryBaseDelayMs * 2 ** attempt);
	}
	throw lastError instanceof Error ? lastError : /* @__PURE__ */ new Error(`POST ${params.url} failed`);
}
function trimTrailingNewline(line) {
	return line.endsWith("\r") ? line.slice(0, -1) : line;
}
const maxHttpErrorBodyBytes = 4096;
const maxHttpErrorDetailChars = 256;
const errorTextDecoder = new TextDecoder();
async function formatHttpErrorMessage(prefix, response) {
	let raw = "";
	try {
		const result = await readBoundedBytes(response, maxHttpErrorBodyBytes, "error response");
		if (result.ok) raw = errorTextDecoder.decode(result.value);
	} catch {
		raw = "";
	}
	let detail = "";
	const trimmed = raw.trim();
	if (trimmed.length > 0) try {
		const parsed = JSON.parse(trimmed);
		if (typeof parsed === "object" && parsed !== null) {
			const record = parsed;
			if (typeof record.error === "string" && record.error.trim().length > 0) detail = record.error.trim();
			else if (typeof record.message === "string" && record.message.trim().length > 0) detail = record.message.trim();
		}
	} catch {
		detail = trimmed;
	}
	const normalized = detail.replaceAll("\r", " ").replaceAll("\n", " ").trim();
	const truncated = normalized.length > maxHttpErrorDetailChars ? `${normalized.slice(0, maxHttpErrorDetailChars)}...` : normalized;
	return truncated.length > 0 ? `${prefix}: HTTP ${response.status} (${truncated})` : `${prefix}: HTTP ${response.status}`;
}
var BatchLogReporter = class {
	target;
	maxChunkBytes;
	maxTailBytes;
	flushIntervalMs;
	maxRetries;
	retryBaseDelayMs;
	fetchImpl;
	sleep;
	now;
	onEcho;
	onError;
	pendingChunks = [];
	activeBufferStream = null;
	activeBufferText = "";
	activeBufferBytes = 0;
	lineRemainders = {
		stdout: "",
		stderr: "",
		system: ""
	};
	tailText = "";
	flushTimer = null;
	flushChain = Promise.resolve();
	constructor(options = {}) {
		this.target = options.target;
		this.maxChunkBytes = Math.min(options.maxChunkBytes ?? 65536, maxLogChunkBytes);
		this.maxTailBytes = options.maxTailBytes ?? 65536;
		this.flushIntervalMs = options.flushIntervalMs ?? 2e3;
		this.maxRetries = options.maxRetries ?? 3;
		this.retryBaseDelayMs = options.retryBaseDelayMs ?? 250;
		this.fetchImpl = options.fetchImpl ?? fetch;
		this.sleep = options.sleep ?? defaultSleep;
		this.now = options.now ?? (() => Date.now());
		this.onEcho = options.onEcho;
		this.onError = options.onError;
	}
	startTimer() {
		if (this.flushTimer !== null || this.target === void 0 || this.flushIntervalMs <= 0) return;
		this.flushTimer = setInterval(() => {
			this.flush().catch((error) => {
				this.onError?.(error);
			});
		}, this.flushIntervalMs);
		this.flushTimer.unref?.();
	}
	stopTimer() {
		if (this.flushTimer !== null) {
			clearInterval(this.flushTimer);
			this.flushTimer = null;
		}
	}
	pushText(chunk, stream = "stdout") {
		const lines = (this.lineRemainders[stream] + chunk).split("\n");
		this.lineRemainders[stream] = lines.pop() ?? "";
		for (const line of lines) this.pushLine(trimTrailingNewline(line), stream);
	}
	pushLine(rawLine, stream = "stdout") {
		const parsed = parseNixLogLine(rawLine);
		const rendered = parsed.kind === "event" ? renderNixLogEvent(parsed.event) : parsed.kind === "text" ? parsed.text : parsed.raw;
		if (rendered.length > 0) {
			this.onEcho?.(`${rendered}\n`, stream);
			this.appendTail(`${rendered}\n`);
		}
		if (this.target === void 0) return;
		const wireLine = `${rawLine}\n`;
		const wireBytes = utf8ByteLength(wireLine);
		if (wireBytes > this.maxChunkBytes) {
			this.commitActiveBuffer();
			for (const piece of splitIntoUtf8Chunks(wireLine, this.maxChunkBytes)) this.pendingChunks.push({
				stream,
				text: piece,
				bytes: utf8ByteLength(piece)
			});
			return;
		}
		if (this.activeBufferStream !== null && (this.activeBufferStream !== stream || this.activeBufferBytes + wireBytes > this.maxChunkBytes)) this.commitActiveBuffer();
		this.activeBufferStream = stream;
		this.activeBufferText += wireLine;
		this.activeBufferBytes += wireBytes;
	}
	getTailText() {
		return this.tailText;
	}
	async flushIfReady() {
		if (this.pendingChunks.length === 0 || this.target === void 0) return;
		await this.drainPendingChunks();
	}
	async flush() {
		this.commitActiveBuffer();
		if (this.pendingChunks.length === 0 || this.target === void 0) return;
		await this.drainPendingChunks();
	}
	async drainPendingChunks() {
		const batch = this.pendingChunks;
		this.pendingChunks = [];
		const target = this.target;
		if (target === void 0) return;
		const task = this.flushChain.then(async () => {
			if (target.kind === "ingest") {
				await this.sendIngestBatch(target, batch);
				return;
			}
			for (const entry of batch) await this.sendChunk(target, entry.stream, entry.text);
		});
		this.flushChain = task.catch(() => {});
		await task;
	}
	async sendIngestBatch(target, entries) {
		const maxEvents = 100;
		const maxBytes = 15e5;
		let events = [];
		let batchBytes = 64;
		const flushBatch = async () => {
			if (events.length === 0) return;
			const response = await postJsonWithRetry({
				url: `${target.serverUrl}/api/v1/ingest/events`,
				bearerToken: target.token,
				body: {
					evaluationId: target.evaluationId,
					events
				},
				fetchImpl: this.fetchImpl,
				maxRetries: this.maxRetries,
				retryBaseDelayMs: this.retryBaseDelayMs,
				sleep: this.sleep
			});
			if (!response.ok) throw new Error(await formatHttpErrorMessage("Failed to upload ingest log chunk", response));
			events = [];
			batchBytes = 64;
		};
		for (const entry of entries) {
			const event = {
				stream: entry.stream,
				chunk: entry.text,
				timestamp: this.now()
			};
			if (target.buildId !== void 0) event.buildId = target.buildId;
			if (target.drvPath !== void 0) event.drvPath = target.drvPath;
			if (target.attemptId !== void 0) event.attemptId = target.attemptId;
			const eventBytes = utf8ByteLength(JSON.stringify(event)) + 1;
			if (events.length > 0 && (events.length >= maxEvents || batchBytes + eventBytes > maxBytes)) await flushBatch();
			events.push(event);
			batchBytes += eventBytes;
		}
		await flushBatch();
	}
	async close() {
		this.stopTimer();
		for (const stream of [
			"stdout",
			"stderr",
			"system"
		]) {
			const remainder = this.lineRemainders[stream];
			if (remainder.length > 0) {
				this.lineRemainders[stream] = "";
				this.pushLine(trimTrailingNewline(remainder), stream);
			}
		}
		await this.flush();
	}
	commitActiveBuffer() {
		if (this.activeBufferStream !== null && this.activeBufferText.length > 0) {
			this.pendingChunks.push({
				stream: this.activeBufferStream,
				text: this.activeBufferText,
				bytes: this.activeBufferBytes
			});
			this.activeBufferStream = null;
			this.activeBufferText = "";
			this.activeBufferBytes = 0;
		}
	}
	appendTail(renderedLine) {
		this.tailText += renderedLine;
		if (this.tailText.length > this.maxTailBytes) this.tailText = this.tailText.slice(this.tailText.length - this.maxTailBytes);
	}
	async sendChunk(target, stream, chunk) {
		const timestamp = this.now();
		const response = await postJsonWithRetry({
			url: `${target.serverUrl}/api/v1/attempts/heartbeat`,
			body: {
				token: target.token,
				timestamp,
				logChunk: chunk,
				stream
			},
			fetchImpl: this.fetchImpl,
			maxRetries: this.maxRetries,
			retryBaseDelayMs: this.retryBaseDelayMs,
			sleep: this.sleep
		});
		if (!response.ok) throw new Error(await formatHttpErrorMessage("Failed to upload attempt log chunk", response));
	}
};
// packages/action/src/common.ts
const actionModeSchema = /* @__PURE__ */ picklist([
	"auto",
	"nix",
	"job"
]);
const actionStateSchema = /* @__PURE__ */ object({
	serverUrl: /* @__PURE__ */ pipe(/* @__PURE__ */ string(), /* @__PURE__ */ minLength(1)),
	oidcAudience: /* @__PURE__ */ pipe(/* @__PURE__ */ string(), /* @__PURE__ */ minLength(1)),
	evaluationId: /* @__PURE__ */ pipe(/* @__PURE__ */ string(), /* @__PURE__ */ minLength(1)),
	attemptId: /* @__PURE__ */ optional(/* @__PURE__ */ string()),
	buildId: /* @__PURE__ */ optional(/* @__PURE__ */ string()),
	mode: /* @__PURE__ */ optional(/* @__PURE__ */ picklist(["nix", "job"])),
	jobName: /* @__PURE__ */ optional(/* @__PURE__ */ string()),
	finalStatus: /* @__PURE__ */ optional(/* @__PURE__ */ picklist([
		"succeeded",
		"failed",
		"cancelled"
	])),
	projectSlug: /* @__PURE__ */ pipe(/* @__PURE__ */ string(), /* @__PURE__ */ minLength(1)),
	jobsetName: /* @__PURE__ */ pipe(/* @__PURE__ */ string(), /* @__PURE__ */ minLength(1)),
	commitSha: /* @__PURE__ */ pipe(/* @__PURE__ */ string(), /* @__PURE__ */ minLength(1)),
	buildLogFile: /* @__PURE__ */ optional(/* @__PURE__ */ string()),
	targetsFile: /* @__PURE__ */ optional(/* @__PURE__ */ string()),
	builtOutputsFile: /* @__PURE__ */ optional(/* @__PURE__ */ string()),
	finalize: /* @__PURE__ */ optional(/* @__PURE__ */ boolean()),
	skipStatusDrvPaths: /* @__PURE__ */ optional(/* @__PURE__ */ array(/* @__PURE__ */ string())),
	targetDerivations: /* @__PURE__ */ optional(/* @__PURE__ */ array(/* @__PURE__ */ object({
		drvPath: /* @__PURE__ */ string(),
		attrPath: /* @__PURE__ */ string(),
		outPaths: /* @__PURE__ */ array(/* @__PURE__ */ string())
	}))),
	cacheUrls: /* @__PURE__ */ array(/* @__PURE__ */ string()),
	createdAt: /* @__PURE__ */ number()
});
const oidcResponseSchema = /* @__PURE__ */ object({ value: /* @__PURE__ */ pipe(/* @__PURE__ */ string(), /* @__PURE__ */ minLength(1)) });
function getActionInput(name, env = process.env) {
	const raw = env[`INPUT_${name.replaceAll(" ", "_").toUpperCase()}`];
	if (raw === void 0) return;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : void 0;
}
function parseBooleanInput(raw, defaultValue, name) {
	if (raw === void 0) return defaultValue;
	const normalized = raw.trim().toLowerCase();
	if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
	if (normalized === "false" || normalized === "0" || normalized === "no") return false;
	throw new Error(`Invalid boolean input ${name}: "${raw}" (expected true or false)`);
}
function splitListInput(raw) {
	if (!raw) return [];
	return raw.replaceAll("\r\n", "\n").replaceAll(",", "\n").split("\n").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}
async function appendGithubKeyValues(filePath, entries) {
	const lines = [];
	for (const [key, value] of Object.entries(entries)) {
		const delimiter = `UNICI_EOF_${crypto.randomUUID()}`;
		lines.push(`${key}<<${delimiter}\n${value}\n${delimiter}\n`);
	}
	if (lines.length > 0) await appendFile(filePath, lines.join(""), "utf8");
}
async function writeActionState(path, state) {
	const tempPath = `${path}.tmp-${crypto.randomUUID()}`;
	await writeFile(tempPath, JSON.stringify(state, null, 2), {
		encoding: "utf8",
		mode: 384
	});
	await rename(tempPath, path);
}
async function readActionState(path) {
	const raw = await readFile(path, "utf8");
	const decoded = JSON.parse(raw);
	return parse(actionStateSchema, decoded);
}
function normalizeJobStatus(raw) {
	const normalized = raw?.trim().toLowerCase();
	if (normalized === "success" || normalized === "succeeded") return "succeeded";
	if (normalized === "failure" || normalized === "failed") return "failed";
	if (normalized === "cancelled" || normalized === "canceled") return "cancelled";
}
function inferRunnerSystem(env = process.env) {
	const os = env.RUNNER_OS?.trim().toLowerCase();
	const arch = env.RUNNER_ARCH?.trim().toLowerCase();
	if (os === "linux" && arch === "x64") return "x86_64-linux";
	if (os === "linux" && arch === "arm64") return "aarch64-linux";
	if (os === "macos" && arch === "arm64") return "aarch64-darwin";
	if (os === "macos" && arch === "x64") return "x86_64-darwin";
	return "unknown";
}
async function fetchGitHubOidcToken(params) {
	if (!params.requestUrl || !params.requestToken) throw new Error("Missing GitHub Actions OIDC environment (ACTIONS_ID_TOKEN_REQUEST_URL / ACTIONS_ID_TOKEN_REQUEST_TOKEN); ensure permissions include id-token: write");
	const base = normalizeHttpUrl(params.requestUrl, "ACTIONS_ID_TOKEN_REQUEST_URL");
	const url = new URL(base);
	url.searchParams.set("audience", params.audience);
	const response = await (params.fetchImpl ?? fetch)(url, {
		redirect: "manual",
		headers: {
			authorization: `Bearer ${params.requestToken}`,
			accept: "application/json"
		}
	});
	if (!response.ok) throw new Error(`Failed to fetch GitHub Actions OIDC token: HTTP ${response.status}`);
	return parse(oidcResponseSchema, await response.json()).value;
}
function inferPrNumber(githubRef) {
	if (!githubRef || !githubRef.startsWith("refs/pull/")) return null;
	const rest = githubRef.slice(10);
	const slashIndex = rest.indexOf("/");
	const rawNumber = slashIndex >= 0 ? rest.slice(0, slashIndex) : rest;
	if (rawNumber.length === 0) return null;
	const parsed = Number(rawNumber);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}
function inferJobsetName(env = process.env) {
	const prNumber = inferPrNumber(env.GITHUB_REF);
	if (prNumber !== null) return `pr-${prNumber}`;
	if (env.GITHUB_REF_NAME && env.GITHUB_REF_NAME.length > 0) return env.GITHUB_REF_NAME;
	const ref = env.GITHUB_REF ?? "";
	if (ref.startsWith("refs/heads/")) return ref.slice(11);
	if (ref.startsWith("refs/tags/")) return ref.slice(10);
	return "default";
}
const eventPayloadSchema = /* @__PURE__ */ looseObject({ pull_request: /* @__PURE__ */ optional(/* @__PURE__ */ looseObject({ head: /* @__PURE__ */ optional(/* @__PURE__ */ looseObject({ repo: /* @__PURE__ */ optional(/* @__PURE__ */ nullable(/* @__PURE__ */ looseObject({ full_name: /* @__PURE__ */ optional(/* @__PURE__ */ string()) }))) })) })) });
async function inferTrustTier(env = process.env, readFileText = (path) => readFile(path, "utf8")) {
	const explicit = env.UNICI_TRUST_TIER;
	if (explicit !== void 0) return parse(trustTierSchema, explicit);
	if (env.GITHUB_EVENT_NAME !== "pull_request" && env.GITHUB_EVENT_NAME !== "pull_request_target") return "trusted_only";
	const eventPath = env.GITHUB_EVENT_PATH;
	const repoFullName = env.GITHUB_REPOSITORY;
	if (!eventPath || !repoFullName) return "ephemeral_sandboxed";
	try {
		const raw = await readFileText(eventPath);
		const parsed = /* @__PURE__ */ safeParse(eventPayloadSchema, JSON.parse(raw));
		if (!parsed.success) return "ephemeral_sandboxed";
		return parsed.output.pull_request?.head?.repo?.full_name === repoFullName ? "trusted_only" : "ephemeral_sandboxed";
	} catch {
		return "ephemeral_sandboxed";
	}
}
export { BatchLogReporter, actionModeSchema, appendGithubKeyValues, applyScheduledTargetsOverlay, array, classifyNixFailure, fetchGitHubOidcToken, formatHttpErrorMessage, getActionInput, inferJobsetName, inferPrNumber, inferRunnerSystem, inferTrustTier, looseObject, maxLogChunkBytes, minLength, normalizeHttpUrl, normalizeJobStatus, nullable, optional, parse, parseBooleanInput, parseNixEvalJobsOutput, pipe, postJsonWithRetry, readActionState, safeParse, splitListInput, string, writeActionState };
