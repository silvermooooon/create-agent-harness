// Mode presets, delivery repo mappings, and deterministic dependency-closure resolution.

export type HarnessMode = "local-tui" | "server-sdk" | "server-api" | "server-web";

export type ServerStorageKind = "postgres-s3" | "postgres-workspace" | "postgres-db-blob" | "memory-dev";

export type AddonKind = "mcp" | "codemode";

export type ProviderPreset = "openai" | "azure" | "both";

export type RepoGroup = "core" | "server" | "local" | "addons" | "web" | "cli";

export interface ModuleManifest {
	readonly name: string;
	readonly layer: number;
	readonly repoGroup: RepoGroup;
	readonly description: string;
	readonly internalDeps: readonly string[];
	readonly externalDeps: Readonly<Record<string, string>>;
	readonly devDeps?: Readonly<Record<string, string>>;
	readonly allowNodeBuiltins?: boolean;
	readonly allowDynamicImports?: boolean;
	readonly allowedBuiltinSchemes?: readonly string[];
	readonly assets?: readonly string[];
	readonly exports?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export const REPO_GROUP_TO_REPO_NAME: Readonly<Record<RepoGroup, string>> = {
	core: "agent-harness-core",
	server: "agent-harness-server",
	local: "agent-harness-local",
	addons: "agent-harness-addons",
	web: "agent-harness-web",
	cli: "create-agent-harness",
};

/** Compute topologically ordered transitive closure of package names from `manifests`. */
export function resolveSelectedPackages(params: {
	readonly manifests: ReadonlyMap<string, ModuleManifest>;
	readonly mode: HarnessMode;
	readonly storage: ServerStorageKind;
	readonly addons: readonly AddonKind[];
}): string[] {
	const roots: string[] = [];

	switch (params.mode) {
		case "local-tui":
			roots.push("coding-agent");
			break;
		case "server-sdk":
			roots.push("cluster");
			if (params.storage === "postgres-s3") {
				roots.push("blob-s3");
			}
			for (const addon of params.addons) {
				roots.push(addon);
			}
			break;
		case "server-api":
			roots.push("server");
			if (params.storage === "postgres-s3") {
				roots.push("blob-s3");
			}
			for (const addon of params.addons) {
				roots.push(addon);
			}
			break;
		case "server-web":
			roots.push("server", "web");
			if (params.storage === "postgres-s3") {
				roots.push("blob-s3");
			}
			for (const addon of params.addons) {
				roots.push(addon);
			}
			break;
	}

	const visited = new Set<string>();
	const ordered: string[] = [];

	function visit(pkgName: string): void {
		if (visited.has(pkgName)) return;
		const manifest = params.manifests.get(pkgName);
		if (!manifest) {
			throw new Error(`Unknown package in dependency closure: ${pkgName}`);
		}
		visited.add(pkgName);
		for (const dep of manifest.internalDeps) {
			visit(dep);
		}
		ordered.push(pkgName);
	}

	for (const root of roots) {
		visit(root);
	}

	return ordered;
}
