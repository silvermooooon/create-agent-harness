// Project scaffolder engine: extracts minimal selected module closures from local source or split intranet Git repos.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	type AddonKind,
	type HarnessMode,
	type ModuleManifest,
	type ProviderPreset,
	REPO_GROUP_TO_REPO_NAME,
	resolveSelectedPackages,
	type ServerStorageKind,
} from "./presets.ts";

export type ScaffoldSource =
	| { readonly kind: "local"; readonly rootDir: string }
	| { readonly kind: "git"; readonly baseUrl: string; readonly ref?: string };

export interface ScaffoldConfig {
	readonly targetDir: string;
	readonly projectName?: string;
	readonly mode: HarnessMode;
	readonly storage: ServerStorageKind;
	readonly addons: readonly AddonKind[];
	readonly provider: ProviderPreset;
	readonly pgSchema?: string;
	readonly npmRegistryUrl?: string;
	readonly source: ScaffoldSource;
}

export interface ScaffoldResult {
	readonly targetDir: string;
	readonly selectedPackages: readonly string[];
	readonly externalDependencies: Readonly<Record<string, string>>;
	readonly sqlFiles: readonly string[];
}

/** Discover `packages/<name>/module.json` manifests in a workspace directory. */
export function loadManifestsFromRoot(rootDir: string): Map<string, ModuleManifest> {
	const packagesDir = join(rootDir, "packages");
	const manifests = new Map<string, ModuleManifest>();
	if (!existsSync(packagesDir)) return manifests;
	for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const manifestPath = join(packagesDir, entry.name, "module.json");
		if (!existsSync(manifestPath)) continue;
		const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as ModuleManifest;
		manifests.set(entry.name, parsed);
	}
	return manifests;
}

/**
 * Scaffold a minimal, audit-ready standalone TypeScript project in `config.targetDir` containing
 * ONLY the packages, SQL scripts, and npm dependencies required for the chosen mode and storage.
 */
export async function scaffoldProject(config: ScaffoldConfig): Promise<ScaffoldResult> {
	const targetDir = resolve(config.targetDir);
	const projectName = config.projectName ?? inferProjectName(targetDir);

	let stagingRoot: string;
	let tempCloneRoot: string | null = null;

	try {
		if (config.source.kind === "local") {
			stagingRoot = resolve(config.source.rootDir);
		} else {
			tempCloneRoot = mkdtempSync(join(tmpdir(), "agent-harness-scaffold-"));
			stagingRoot = hydrateFromSplitGitRepos(tempCloneRoot, config.source.baseUrl, config.source.ref ?? "main");
		}

		const manifests = loadManifestsFromRoot(stagingRoot);
		const selectedPackages = resolveSelectedPackages({
			manifests,
			mode: config.mode,
			storage: config.storage,
			addons: config.addons,
		});

		mkdirSync(join(targetDir, "packages"), { recursive: true });
		mkdirSync(join(targetDir, "scripts"), { recursive: true });

		// 1. Copy ONLY selected packages + their `module.json` and declared assets
		const mergedExternalDeps: Record<string, string> = {};
		const mergedDevDeps: Record<string, string> = {
			"@types/node": "22.19.19",
			typescript: "5.9.3",
		};
		const mergedExports: Record<string, Record<string, string>> = {};

		for (const pkgName of selectedPackages) {
			const manifest = manifests.get(pkgName)!;
			const srcPkgDir = join(stagingRoot, "packages", pkgName);
			const destPkgDir = join(targetDir, "packages", pkgName);
			mkdirSync(destPkgDir, { recursive: true });
			cpSync(join(srcPkgDir, "module.json"), join(destPkgDir, "module.json"));
			cpSync(join(srcPkgDir, "src"), join(destPkgDir, "src"), { recursive: true });

			for (const assetSubdir of manifest.assets ?? []) {
				const assetSrc = join(srcPkgDir, assetSubdir);
				if (existsSync(assetSrc)) {
					cpSync(assetSrc, join(destPkgDir, assetSubdir), { recursive: true });
				}
			}

			Object.assign(mergedExternalDeps, manifest.externalDeps);
			Object.assign(mergedDevDeps, manifest.devDeps ?? {});
			Object.assign(mergedExports, manifest.exports ?? {});
		}

		// 2. Copy dynamic layering verifier script
		const checkLayeringSrc = join(stagingRoot, "scripts", "check-layering.mjs");
		if (existsSync(checkLayeringSrc)) {
			cpSync(checkLayeringSrc, join(targetDir, "scripts", "check-layering.mjs"));
		}

		// 3. Copy ONLY relevant SQL scripts for server modes
		const copiedSqlFiles: string[] = [];
		if (config.mode !== "local-tui" && config.storage !== "memory-dev") {
			const sqlDestDir = join(targetDir, "sql");
			mkdirSync(sqlDestDir, { recursive: true });
			const sqlSourceDir = existsSync(join(stagingRoot, "docs", "sql"))
				? join(stagingRoot, "docs", "sql")
				: join(stagingRoot, "sql");

			const coreSql = join(sqlSourceDir, "001_durable_core.sql");
			if (existsSync(coreSql)) {
				cpSync(coreSql, join(sqlDestDir, "001_durable_core.sql"));
				copiedSqlFiles.push("sql/001_durable_core.sql");
			}
			if (config.storage === "postgres-db-blob") {
				const blobSql = join(sqlSourceDir, "002_optional_pg_blobs.sql");
				if (existsSync(blobSql)) {
					cpSync(blobSql, join(sqlDestDir, "002_optional_pg_blobs.sql"));
					copiedSqlFiles.push("sql/002_optional_pg_blobs.sql");
				}
			}
		}

		// 4. Generate `packages/app-entry` tailored bootstrap entrypoint + `module.json`
		writeAppEntryPackage({
			targetDir,
			mode: config.mode,
			storage: config.storage,
			addons: config.addons,
			provider: config.provider,
			pgSchema: config.pgSchema,
			selectedPackages,
			manifests,
		});

		// 5. Generate minimal `package.json`, `tsconfig.json`, `.gitignore`, `.env.example`, optional `.npmrc`, and `harness.manifest.json`
		const sortedDeps = sortObjectKeys(mergedExternalDeps);
		const sortedDevDeps = sortObjectKeys(mergedDevDeps);
		const pkgJson = {
			name: projectName,
			version: "0.1.0",
			private: true,
			type: "module",
			...(config.mode === "local-tui"
				? {
						bin: {
							"agent-local": "./dist/coding-agent/src/cli.js",
						},
					}
				: {}),
			exports: mergedExports,
			scripts: {
				typecheck: "tsc --noEmit",
				"check:layers": "node scripts/check-layering.mjs",
				check: "npm run typecheck && npm run check:layers",
				build: "tsc",
				start: "node dist/app-entry/src/main.js",
				clean: "rm -rf dist",
			},
			dependencies: sortedDeps,
			devDependencies: sortedDevDeps,
		};
		writeFileSync(join(targetDir, "package.json"), `${JSON.stringify(pkgJson, null, "\t")}\n`, "utf8");

		const tsconfig = {
			compilerOptions: {
				target: "ES2024",
				module: "Node16",
				lib: ["ES2024"],
				strict: true,
				erasableSyntaxOnly: true,
				verbatimModuleSyntax: true,
				esModuleInterop: true,
				skipLibCheck: true,
				forceConsistentCasingInFileNames: true,
				declaration: true,
				declarationMap: true,
				sourceMap: true,
				inlineSources: true,
				inlineSourceMap: false,
				moduleResolution: "Node16",
				resolveJsonModule: true,
				allowImportingTsExtensions: true,
				rewriteRelativeImportExtensions: true,
				rootDir: "./packages",
				outDir: "./dist",
				types: ["node"],
			},
			include: ["packages/*/src/**/*.ts", "packages/*/src/**/*.d.ts"],
			exclude: ["node_modules", "dist"],
		};
		writeFileSync(join(targetDir, "tsconfig.json"), `${JSON.stringify(tsconfig, null, "\t")}\n`, "utf8");

		writeFileSync(
			join(targetDir, ".gitignore"),
			"node_modules/\ndist/\n.DS_Store\n*.log\n.env\n.env.*\n",
			"utf8",
		);

		if (config.npmRegistryUrl) {
			writeFileSync(join(targetDir, ".npmrc"), `registry=${config.npmRegistryUrl}\n`, "utf8");
		}

		writeFileSync(join(targetDir, ".env.example"), renderEnvExample(config), "utf8");

		const auditManifest = {
			generatedAt: new Date().toISOString(),
			projectName,
			mode: config.mode,
			storage: config.storage,
			addons: config.addons,
			provider: config.provider,
			...(config.pgSchema ? { pgSchema: config.pgSchema } : {}),
			source: config.source.kind === "git" ? { kind: "git", baseUrl: config.source.baseUrl, ref: config.source.ref ?? "main" } : { kind: "local" },
			packages: selectedPackages,
			externalDependencies: sortedDeps,
			sqlFiles: copiedSqlFiles,
		};
		writeFileSync(join(targetDir, "harness.manifest.json"), `${JSON.stringify(auditManifest, null, 2)}\n`, "utf8");

		return {
			targetDir,
			selectedPackages: [...selectedPackages, "app-entry"],
			externalDependencies: sortedDeps,
			sqlFiles: copiedSqlFiles,
		};
	} finally {
		if (tempCloneRoot) {
			rmSync(tempCloneRoot, { recursive: true, force: true });
		}
	}
}

function hydrateFromSplitGitRepos(stagingRoot: string, baseUrl: string, ref: string): string {
	const normalizedBase = baseUrl.replace(/\/+$/, "");
	mkdirSync(join(stagingRoot, "packages"), { recursive: true });
	mkdirSync(join(stagingRoot, "scripts"), { recursive: true });
	mkdirSync(join(stagingRoot, "docs", "sql"), { recursive: true });

	const cloneDir = join(stagingRoot, "_clones");
	mkdirSync(cloneDir, { recursive: true });

	for (const group of ["core", "server", "local", "addons", "web"] as const) {
		const repoName = REPO_GROUP_TO_REPO_NAME[group];
		const repoUrl = `${normalizedBase}/${repoName}.git`;
		const destClone = join(cloneDir, repoName);
		try {
			execFileSync("git", ["clone", "--depth", "1", "--branch", ref, repoUrl, destClone], {
				stdio: "pipe",
			});
		} catch {
			// Skip optional split repos not needed or unavailable for this target baseUrl.
			continue;
		}
		if (existsSync(join(destClone, "packages"))) {
			for (const entry of readdirSync(join(destClone, "packages"), { withFileTypes: true })) {
				if (entry.isDirectory()) {
					cpSync(join(destClone, "packages", entry.name), join(stagingRoot, "packages", entry.name), {
						recursive: true,
					});
				}
			}
		}
		const layerScript = join(destClone, "scripts", "check-layering.mjs");
		if (existsSync(layerScript) && !existsSync(join(stagingRoot, "scripts", "check-layering.mjs"))) {
			cpSync(layerScript, join(stagingRoot, "scripts", "check-layering.mjs"));
		}
		for (const sqlCandidateDir of [join(destClone, "sql"), join(destClone, "docs", "sql")]) {
			if (existsSync(sqlCandidateDir)) {
				cpSync(sqlCandidateDir, join(stagingRoot, "docs", "sql"), { recursive: true });
			}
		}
	}

	return stagingRoot;
}

function writeAppEntryPackage(params: {
	readonly targetDir: string;
	readonly mode: HarnessMode;
	readonly storage: ServerStorageKind;
	readonly addons: readonly AddonKind[];
	readonly provider: ProviderPreset;
	readonly pgSchema?: string;
	readonly selectedPackages: readonly string[];
	readonly manifests: ReadonlyMap<string, ModuleManifest>;
}): void {
	const appDir = join(params.targetDir, "packages", "app-entry");
	mkdirSync(join(appDir, "src"), { recursive: true });

	const appModuleJson: ModuleManifest = {
		name: "app-entry",
		layer: 5,
		repoGroup: "cli",
		description: "Generated application entrypoint assembling selected agent-harness packages",
		internalDeps: params.selectedPackages,
		externalDeps: params.mode !== "local-tui" && params.storage !== "memory-dev" ? { pg: "8.23.1" } : {},
		devDeps: {},
		allowNodeBuiltins: true,
		allowDynamicImports: false,
	};
	writeFileSync(join(appDir, "module.json"), `${JSON.stringify(appModuleJson, null, "\t")}\n`, "utf8");

	if (params.mode === "local-tui") {
		writeFileSync(join(appDir, "src", "main.ts"), renderLocalMainTs(), "utf8");
	} else if (params.mode === "server-sdk") {
		writeFileSync(join(appDir, "src", "runtime.ts"), renderServerSdkRuntimeTs(params), "utf8");
		writeFileSync(join(appDir, "src", "main.ts"), renderServerSdkMainTs(params), "utf8");
	} else {
		writeFileSync(join(appDir, "src", "main.ts"), renderServerMainTs(params), "utf8");
	}
}

function renderLocalMainTs(): string {
	return `// Generated entrypoint for local interactive coding/TUI mode.
import { main } from "../../coding-agent/src/main.ts";

await main(process.argv.slice(2));
`;
}

function renderServerSdkRuntimeTs(params: {
	readonly storage: ServerStorageKind;
	readonly provider: ProviderPreset;
	readonly pgSchema?: string;
}): string {
	const includeS3 = params.storage === "postgres-s3";
	const includePgBlob = params.storage === "postgres-db-blob";
	const includeWorkspace = params.storage === "postgres-workspace";
	const includeMemoryOnly = params.storage === "memory-dev";

	const providerSetup =
		params.provider === "azure"
			? `models.setProvider(azureProvider());\n\tconst defaultModel = models.getModel("azure", "gpt-5.4") ?? models.getModels()[0];`
			: params.provider === "openai"
				? `models.setProvider(openaiProvider());\n\tconst defaultModel = models.getModel("openai", "gpt-5.4") ?? models.getModels()[0];`
				: `models.setProvider(openaiProvider());\n\tmodels.setProvider(azureProvider());\n\tconst defaultModel = models.getModel("openai", "gpt-5.4") ?? models.getModels()[0];`;

	const aiProviderImports =
		params.provider === "azure"
			? `import { azureProvider } from "../../ai/src/providers/azure.ts";`
			: params.provider === "openai"
				? `import { openaiProvider } from "../../ai/src/providers/openai.ts";`
				: `import { azureProvider } from "../../ai/src/providers/azure.ts";\nimport { openaiProvider } from "../../ai/src/providers/openai.ts";`;

	if (includeMemoryOnly) {
		return `// Generated L5 SDK foundation starter (in-memory dev mode, zero packages/server dependency).
import { createModels } from "../../ai/src/index.ts";
${aiProviderImports}
import { MemoryLiveEventBus } from "../../cluster/src/index.ts";
import { MemorySessionStorage } from "../../session/src/index.ts";

export function createMemoryHarnessFoundation() {
	const models = createModels();
	${providerSetup}
	if (!defaultModel) {
		throw new Error("No built-in chat model registered.");
	}
	return {
		models,
		defaultModel,
		sessionStorage: new MemorySessionStorage(),
		eventBus: new MemoryLiveEventBus(),
	};
}
`;
	}

	const schemaDefault = params.pgSchema ? JSON.stringify(params.pgSchema) : `""`;
	const blobSetup = includeS3
		? `const blobStore = new S3BlobStore({
		endpoint: process.env.S3_ENDPOINT ?? "http://127.0.0.1:9000",
		region: process.env.S3_REGION ?? "us-east-1",
		bucket: process.env.S3_BUCKET ?? "agent-blobs",
		accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "",
		secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "",
	});`
		: includePgBlob
			? `const blobStore = new PostgresBlobStore(pool);`
			: includeWorkspace
				? `const workspaceBaseUrl = (process.env.WORKSPACE_BASE_URL ?? "https://workspace.internal").replace(/\\/+$/, "");
	const blobStore: BlobStore = {
		scheme: "workspace",
		canResolve: (uri) => uri.startsWith("workspace://") || uri.startsWith(\`\${workspaceBaseUrl}/\`),
		async put(data, ctx) {
			const url = \`\${workspaceBaseUrl}/api/v1/tenants/\${encodeURIComponent(ctx.tenantId)}/users/\${encodeURIComponent(ctx.userId)}/sessions/\${encodeURIComponent(ctx.sessionId)}/blobs/\${ctx.sha256}\`;
			const res = await fetch(url, {
				method: "PUT",
				headers: { "Content-Type": ctx.mimeType, "X-Content-Sha256": ctx.sha256 },
				body: Buffer.from(data.buffer, data.byteOffset, data.byteLength),
				signal: ctx.signal,
			});
			if (!res.ok) throw new Error(\`Workspace upload failed: HTTP \${String(res.status)}\`);
			const body = (await res.json()) as { url?: string };
			return { uri: body.url ?? url };
		},
		async get(ref, ctx) {
			const res = await fetch(ref.uri, { signal: ctx.signal });
			if (!res.ok) throw new Error(\`Workspace fetch failed: HTTP \${String(res.status)}\`);
			return new Uint8Array(await res.arrayBuffer());
		},
	};`
				: `const blobStore = undefined;`;

	return `// Generated L5 SDK foundation factory over clean L0-L4 packages (zero packages/server HTTP shell).
import { Pool } from "pg";
import { createModels } from "../../ai/src/index.ts";
${aiProviderImports}
${includeS3 ? `import { S3BlobStore } from "../../blob-s3/src/index.ts";\n` : ""}import {
	DurableApprovalService,
	DurableSubagentCoordinator,
	MemoryLiveEventBus,
	type SessionRuntimeResolver,
	WorkerHost,
} from "../../cluster/src/index.ts";
import {
	PostgresCoordinationStore,
	PostgresSessionStorage${includePgBlob ? ", PostgresBlobStore" : ""},
} from "../../postgres/src/index.ts";
${includeWorkspace ? `import type { BlobStore } from "../../session/src/index.ts";\n` : ""}
export interface HarnessFoundationOptions {
	readonly databaseUrl?: string;
	readonly pgSchema?: string;
	readonly runtimeResolver?: SessionRuntimeResolver;
}

export function createHarnessFoundation(options: HarnessFoundationOptions = {}) {
	const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
	if (!databaseUrl) {
		throw new Error("DATABASE_URL environment variable is required.");
	}
	const pgSchema = (options.pgSchema ?? process.env.PG_SCHEMA ?? ${schemaDefault}).trim();
	const pool = new Pool({
		connectionString: databaseUrl,
		...(pgSchema && pgSchema !== "public" ? { options: \`-c search_path=\${pgSchema},public\` } : {}),
	});

	const models = createModels();
	${providerSetup}
	if (!defaultModel) {
		throw new Error("No built-in chat model configured.");
	}

	const sessionStorage = new PostgresSessionStorage(pool);
	const coordinationStore = new PostgresCoordinationStore(pool, sessionStorage);
	const eventBus = new MemoryLiveEventBus();
	${blobSetup}

	let workerHost: WorkerHost;
	const approvalService = new DurableApprovalService({
		coordinationStore,
		onWakeTarget: () => workerHost.notifyWorkAvailable(),
	});
	const subagentCoordinator = new DurableSubagentCoordinator({
		sessionStorage,
		coordinationStore,
		onWakeCluster: () => workerHost.notifyWorkAvailable(),
	});

	const defaultResolver: SessionRuntimeResolver = () => ({
		model: defaultModel,
		tools: [subagentCoordinator.createDelegateTool()],
		streamFn: models.streamSimple.bind(models),
		onAgentEvent: (identity, runId, event) =>
			eventBus.publish({
				tenantId: identity.tenantId,
				userId: identity.userId,
				sessionId: identity.sessionId,
				runId,
				event,
				timestamp: Date.now(),
			}),
	});

	workerHost = new WorkerHost({
		sessionStorage,
		coordinationStore,
		blobStore,
		runtimeResolver: options.runtimeResolver ?? defaultResolver,
	});

	return {
		pool,
		pgSchema: pgSchema || "public",
		models,
		defaultModel,
		sessionStorage,
		coordinationStore,
		eventBus,
		blobStore,
		approvalService,
		subagentCoordinator,
		workerHost,
		async close() {
			await workerHost.stop();
			await eventBus.close();
			await pool.end();
		},
	};
}
`;
}

function renderServerSdkMainTs(params: { readonly storage: ServerStorageKind }): string {
	if (params.storage === "memory-dev") {
		return `// Generated L5 SDK development entrypoint (in-memory). Mount your custom L5 API/domain here.
import { createMemoryHarnessFoundation } from "./runtime.ts";

const runtime = createMemoryHarnessFoundation();
console.log(\`[agent-harness] Memory SDK foundation ready (default model: \${runtime.defaultModel.id}).\`);
`;
	}
	return `// Generated L5 SDK development entrypoint. Mount your custom L5 API, WebSocket, and domain modules here.
import { createHarnessFoundation } from "./runtime.ts";

const runtime = createHarnessFoundation();
runtime.workerHost.start();
console.log(\`[agent-harness] L0-L4 WorkerHost started (schema=\${runtime.pgSchema}, model=\${runtime.defaultModel.id}).\`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
	process.on(sig, () => {
		void (async () => {
			await runtime.close();
			process.exit(0);
		})();
	});
}
`;
}

function renderServerMainTs(params: {
	readonly mode: HarnessMode;
	readonly storage: ServerStorageKind;
	readonly addons: readonly AddonKind[];
	readonly provider: ProviderPreset;
}): string {
	const includeWeb = params.mode === "server-web";
	const includeS3 = params.storage === "postgres-s3";
	const includePgBlob = params.storage === "postgres-db-blob";
	const includeWorkspace = params.storage === "postgres-workspace";
	const includeMemoryOnly = params.storage === "memory-dev";

	const providerSetup =
		params.provider === "azure"
			? `models.setProvider(azureProvider());\nconst defaultModel = models.getModel("azure", "gpt-5.4") ?? models.getModels()[0];`
			: params.provider === "openai"
				? `models.setProvider(openaiProvider());\nconst defaultModel = models.getModel("openai", "gpt-5.4") ?? models.getModels()[0];`
				: `models.setProvider(openaiProvider());\nmodels.setProvider(azureProvider());\nconst defaultModel = models.getModel("openai", "gpt-5.4") ?? models.getModels()[0];`;

	const aiProviderImports =
		params.provider === "azure"
			? `import { azureProvider } from "../../ai/src/providers/azure.ts";`
			: params.provider === "openai"
				? `import { openaiProvider } from "../../ai/src/providers/openai.ts";`
				: `import { azureProvider } from "../../ai/src/providers/azure.ts";\nimport { openaiProvider } from "../../ai/src/providers/openai.ts";`;

	if (includeMemoryOnly) {
		return `// Generated entrypoint for single-process in-memory server/dev mode.
import { createModels } from "../../ai/src/index.ts";
${aiProviderImports}
import { MemorySessionStorage } from "../../session/src/index.ts";
import { createAgentHttpServer, MemoryLiveEventBus } from "../../server/src/index.ts";
${includeWeb ? `import { createWebConsoleHandler } from "../../web/src/index.ts";\n` : ""}
const models = createModels();
${providerSetup}
if (!defaultModel) {
	throw new Error("No built-in chat model registered.");
}

const sessionStorage = new MemorySessionStorage();
const eventBus = new MemoryLiveEventBus();
const httpServer = createAgentHttpServer({
	sessionStorage,
	eventBus,
${includeWeb ? `	webHandler: createWebConsoleHandler({ title: "Agent Harness (Memory Dev)" }),\n` : ""}});

const port = Number(process.env.PORT ?? "3000");
const addr = await httpServer.listen(port, "0.0.0.0");
console.log(\`[agent-harness] Memory dev server listening on http://\${addr.host}:\${String(addr.port)}\`);
`;
	}

	const blobSetup = includeS3
		? `const blobStore = new S3BlobStore({
	endpoint: process.env.S3_ENDPOINT ?? "http://127.0.0.1:9000",
	region: process.env.S3_REGION ?? "us-east-1",
	bucket: process.env.S3_BUCKET ?? "agent-blobs",
	accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "",
	secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "",
});`
		: includePgBlob
			? `const blobStore = new PostgresBlobStore(pool);`
			: includeWorkspace
				? `const workspaceBaseUrl = (process.env.WORKSPACE_BASE_URL ?? "https://workspace.internal").replace(/\\/+$/, "");
const blobStore: BlobStore = {
	scheme: "workspace",
	canResolve: (uri) => uri.startsWith("workspace://") || uri.startsWith(\`\${workspaceBaseUrl}/\`),
	async put(data, ctx) {
		const url = \`\${workspaceBaseUrl}/api/v1/tenants/\${encodeURIComponent(ctx.tenantId)}/users/\${encodeURIComponent(ctx.userId)}/sessions/\${encodeURIComponent(ctx.sessionId)}/blobs/\${ctx.sha256}\`;
		const res = await fetch(url, {
			method: "PUT",
			headers: { "Content-Type": ctx.mimeType, "X-Content-Sha256": ctx.sha256 },
			body: Buffer.from(data.buffer, data.byteOffset, data.byteLength),
			signal: ctx.signal,
		});
		if (!res.ok) throw new Error(\`Workspace upload failed: HTTP \${String(res.status)}\`);
		const body = (await res.json()) as { url?: string };
		return { uri: body.url ?? url };
	},
	async get(ref, ctx) {
		const res = await fetch(ref.uri, { signal: ctx.signal });
		if (!res.ok) throw new Error(\`Workspace fetch failed: HTTP \${String(res.status)}\`);
		return new Uint8Array(await res.arrayBuffer());
	},
};`
				: `const blobStore = undefined;`;

	return `// Generated entrypoint for multi-tenant, multi-user clustered PostgreSQL server.
import { Pool } from "pg";
import { createModels } from "../../ai/src/index.ts";
${aiProviderImports}
${includeS3 ? `import { S3BlobStore } from "../../blob-s3/src/index.ts";\n` : ""}import { DurableApprovalService, DurableSubagentCoordinator, WorkerHost } from "../../cluster/src/index.ts";
import { PostgresCoordinationStore, PostgresSessionStorage${includePgBlob ? ", PostgresBlobStore" : ""} } from "../../postgres/src/index.ts";
${includeWorkspace ? `import type { BlobStore } from "../../session/src/index.ts";\n` : ""}import { createAgentHttpServer, MemoryLiveEventBus } from "../../server/src/index.ts";
${includeWeb ? `import { createWebConsoleHandler } from "../../web/src/index.ts";\n` : ""}
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
	throw new Error("DATABASE_URL environment variable is required.");
}

const pool = new Pool({ connectionString: databaseUrl });
const models = createModels();
${providerSetup}
if (!defaultModel) {
	throw new Error("No built-in chat model configured.");
}

const sessionStorage = new PostgresSessionStorage(pool);
const coordinationStore = new PostgresCoordinationStore(pool, sessionStorage);
const eventBus = new MemoryLiveEventBus();
${blobSetup}

let workerHost: WorkerHost;
const approvalService = new DurableApprovalService({
	coordinationStore,
	onWakeTarget: () => workerHost.notifyWorkAvailable(),
});
const subagentCoordinator = new DurableSubagentCoordinator({
	sessionStorage,
	coordinationStore,
	onWakeCluster: () => workerHost.notifyWorkAvailable(),
});

workerHost = new WorkerHost({
	sessionStorage,
	coordinationStore,
	blobStore,
	runtimeResolver: () => ({
		model: defaultModel,
		tools: [subagentCoordinator.createDelegateTool()],
		streamFn: models.streamSimple.bind(models),
		onAgentEvent: (identity, runId, event) =>
			eventBus.publish({
				tenantId: identity.tenantId,
				userId: identity.userId,
				sessionId: identity.sessionId,
				runId,
				event,
				timestamp: Date.now(),
			}),
	}),
});

const httpServer = createAgentHttpServer({
	sessionStorage,
	coordinationStore,
	approvalService,
	workerHost,
	eventBus,
	blobStore,
${includeWeb ? `	webHandler: createWebConsoleHandler({ title: "Agent Harness Console" }),\n` : ""}});

workerHost.start();
const port = Number(process.env.PORT ?? "3000");
const addr = await httpServer.listen(port, "0.0.0.0");
console.log(\`[agent-harness] Server & WorkerHost listening on http://\${addr.host}:\${String(addr.port)}\`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
	process.on(sig, () => {
		void (async () => {
			await httpServer.close();
			await workerHost.stop();
			await pool.end();
			process.exit(0);
		})();
	});
}
`;
}

function renderEnvExample(config: ScaffoldConfig): string {
	const lines: string[] = [];
	if (config.provider === "openai" || config.provider === "both") {
		lines.push("OPENAI_API_KEY=sk-...");
	}
	if (config.provider === "azure" || config.provider === "both") {
		lines.push("AZURE_OPENAI_API_KEY=");
		lines.push("AZURE_OPENAI_BASE_URL=https://your-resource.openai.azure.com/openai/v1");
	}
	if (config.mode !== "local-tui" && config.storage !== "memory-dev") {
		lines.push("PORT=3000");
		lines.push("DATABASE_URL=postgres://user:pass@127.0.0.1:5432/agent_harness");
		if (config.pgSchema) {
			lines.push(`PG_SCHEMA=${config.pgSchema}`);
		}
		if (config.storage === "postgres-s3") {
			lines.push("S3_ENDPOINT=http://127.0.0.1:9000");
			lines.push("S3_REGION=us-east-1");
			lines.push("S3_BUCKET=agent-blobs");
			lines.push("S3_ACCESS_KEY_ID=minioadmin");
			lines.push("S3_SECRET_ACCESS_KEY=minioadmin");
		} else if (config.storage === "postgres-workspace") {
			lines.push("WORKSPACE_BASE_URL=https://workspace.corp.internal");
		}
	}
	return `${lines.join("\n")}\n`;
}

function inferProjectName(targetDir: string): string {
	const raw = targetDir.split(/[\\/]/).filter(Boolean).pop() ?? "agent-harness-app";
	return raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-") || "agent-harness-app";
}

function sortObjectKeys(obj: Readonly<Record<string, string>>): Record<string, string> {
	const sorted: Record<string, string> = {};
	for (const key of Object.keys(obj).sort()) {
		sorted[key] = obj[key];
	}
	return sorted;
}
