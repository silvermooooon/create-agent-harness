// Interactive and non-interactive CLI entrypoint for scaffolding tailored agent-harness projects.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import type { AddonKind, HarnessMode, ProviderPreset, ServerStorageKind } from "./presets.ts";
import { type ScaffoldSource, scaffoldProject } from "./scaffolder.ts";

interface CliFlags {
	dir?: string;
	mode?: HarnessMode;
	storage?: ServerStorageKind;
	addons: AddonKind[];
	provider?: ProviderPreset;
	pgSchema?: string;
	registry?: string;
	sourceDir?: string;
	gitBaseUrl?: string;
	gitRef?: string;
	yes: boolean;
	install: boolean;
	help: boolean;
}

function parseFlags(argv: readonly string[]): CliFlags {
	const flags: CliFlags = { addons: [], yes: false, install: false, help: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") flags.help = true;
		else if (arg === "--yes" || arg === "-y") flags.yes = true;
		else if (arg === "--install") flags.install = true;
		else if (arg === "--dir" && argv[i + 1]) flags.dir = argv[++i];
		else if (arg === "--mode" && argv[i + 1]) flags.mode = argv[++i] as HarnessMode;
		else if (arg === "--storage" && argv[i + 1]) flags.storage = argv[++i] as ServerStorageKind;
		else if (arg === "--addons" && argv[i + 1]) {
			const raw = argv[++i];
			flags.addons = raw
				.split(",")
				.map((s) => s.trim())
				.filter((s): s is AddonKind => s === "mcp" || s === "codemode");
		} else if (arg === "--provider" && argv[i + 1]) flags.provider = argv[++i] as ProviderPreset;
		else if (arg === "--pg-schema" && argv[i + 1]) flags.pgSchema = argv[++i];
		else if (arg === "--registry" && argv[i + 1]) flags.registry = argv[++i];
		else if (arg === "--source-dir" && argv[i + 1]) flags.sourceDir = argv[++i];
		else if (arg === "--git-base-url" && argv[i + 1]) flags.gitBaseUrl = argv[++i];
		else if (arg === "--git-ref" && argv[i + 1]) flags.gitRef = argv[++i];
	}
	return flags;
}

function defaultMonorepoRoot(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	// Supports both `dist/create-harness/src/cli.js` and `packages/create-harness/src/cli.ts`.
	const candidate = resolve(here, "../../..");
	if (existsSync(join(candidate, "packages", "schema", "module.json"))) {
		return candidate;
	}
	return process.cwd();
}

function printHelp(): void {
	console.log(`create-agent-harness - Interactive modular Agent Harness scaffolder

Usage:
  node dist/create-harness/src/cli.js [options]

Options:
  --dir <path>           Target directory to scaffold
  --mode <mode>          local-tui | server-sdk | server-api | server-web
  --storage <kind>       postgres-s3 | postgres-workspace | postgres-db-blob | memory-dev
  --addons <list>        Comma-separated optional addons for server modes: mcp,codemode
  --provider <preset>    openai | azure | both
  --pg-schema <name>     Optional PostgreSQL schema search_path for server modes (e.g. duet)
  --registry <url>       Internal Nexus npm registry URL (writes .npmrc)
  --source-dir <path>    Local monorepo source root (default: auto-detected)
  --git-base-url <url>   Internal Git base URL containing split repos (agent-harness-core, etc.)
  --git-ref <ref>        Git branch or tag to clone when --git-base-url is set (default: main)
  --install              Run npm install --ignore-scripts && npm run build after scaffolding
  -y, --yes              Skip interactive prompts and use flags / defaults
`);
}

async function promptWizard(initial: CliFlags): Promise<{
	readonly dir: string;
	readonly mode: HarnessMode;
	readonly storage: ServerStorageKind;
	readonly addons: readonly AddonKind[];
	readonly provider: ProviderPreset;
	readonly pgSchema?: string;
	readonly registry?: string;
	readonly install: boolean;
}> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		const dirAnswer = (await rl.question(`Target project directory [${initial.dir ?? "./my-agent-harness"}]: `)).trim();
		const dir = dirAnswer || initial.dir || "./my-agent-harness";

		console.log("\nSelect deployment mode:");
		console.log("  1) server-sdk   - Clean L0-L4 durable SaaS foundation for building custom L5 apps/APIs (only openai + pg)");
		console.log("  2) server-api   - Multi-tenant clustered SaaS API + WorkerHost (only openai + pg)");
		console.log("  3) server-web   - Multi-tenant API + WorkerHost + built-in Web Console");
		console.log("  4) local-tui    - Local single-user coding/CLI agent with TUI & full pi tools (no pg)");
		const modeAnswer = (await rl.question("Mode [1-4 or name, default 1]: ")).trim();
		const mode: HarnessMode =
			modeAnswer === "2" || modeAnswer === "server-api"
				? "server-api"
				: modeAnswer === "3" || modeAnswer === "server-web"
					? "server-web"
					: modeAnswer === "4" || modeAnswer === "local-tui"
						? "local-tui"
						: "server-sdk";

		let storage: ServerStorageKind = "postgres-s3";
		let addons: AddonKind[] = [];
		let pgSchema: string | undefined = initial.pgSchema;
		if (mode !== "local-tui") {
			console.log("\nSelect blob / session storage backend:");
			console.log("  1) postgres-s3        - PostgreSQL + internal S3/MinIO (zero DB blob table)");
			console.log("  2) postgres-workspace - PostgreSQL + Workspace URL store skeleton");
			console.log("  3) postgres-db-blob   - PostgreSQL + agent_blobs table fallback");
			console.log("  4) memory-dev         - In-memory single-node dev server (no PG required)");
			const stAnswer = (await rl.question("Storage [1-4, default 1]: ")).trim();
			storage =
				stAnswer === "2" || stAnswer === "postgres-workspace"
					? "postgres-workspace"
					: stAnswer === "3" || stAnswer === "postgres-db-blob"
						? "postgres-db-blob"
						: stAnswer === "4" || stAnswer === "memory-dev"
							? "memory-dev"
							: "postgres-s3";

			if (storage !== "memory-dev") {
				const schemaAnswer = (
					await rl.question(`PostgreSQL schema name [${initial.pgSchema ?? "public"}]: `)
				).trim();
				pgSchema = schemaAnswer || initial.pgSchema || undefined;
			}

			const addonsAnswer = (await rl.question("\nOptional server addons (comma-separated: mcp,codemode) [none]: ")).trim();
			if (addonsAnswer) {
				addons = addonsAnswer
					.split(",")
					.map((s) => s.trim())
					.filter((s): s is AddonKind => s === "mcp" || s === "codemode");
			}
		}

		const provAnswer = (await rl.question("\nModel provider preset (openai | azure | both) [both]: ")).trim();
		const provider: ProviderPreset =
			provAnswer === "openai" || provAnswer === "azure" ? provAnswer : "both";

		const registry = (await rl.question("Internal Nexus npm registry URL (optional, press Enter to skip): ")).trim() || undefined;
		const installAns = (await rl.question("Install dependencies & build now? (y/N): ")).trim().toLowerCase();
		const install = installAns === "y" || installAns === "yes";

		return { dir, mode, storage, addons, provider, pgSchema, registry, install };
	} finally {
		rl.close();
	}
}

export async function runCli(argv: readonly string[]): Promise<void> {
	const flags = parseFlags(argv);
	if (flags.help) {
		printHelp();
		return;
	}

	const interactive = !flags.yes && !(flags.dir && flags.mode) && Boolean(process.stdin.isTTY);
	const resolved = interactive
		? await promptWizard(flags)
		: {
				dir: flags.dir ?? "./my-agent-harness",
				mode: flags.mode ?? "server-sdk",
				storage: flags.storage ?? "postgres-s3",
				addons: flags.addons,
				provider: flags.provider ?? "both",
				pgSchema: flags.pgSchema,
				registry: flags.registry,
				install: flags.install,
			};

	const source: ScaffoldSource = flags.gitBaseUrl
		? { kind: "git", baseUrl: flags.gitBaseUrl, ref: flags.gitRef ?? "main" }
		: { kind: "local", rootDir: flags.sourceDir ?? defaultMonorepoRoot() };

	const result = await scaffoldProject({
		targetDir: resolved.dir,
		mode: resolved.mode,
		storage: resolved.storage,
		addons: resolved.addons,
		provider: resolved.provider,
		pgSchema: resolved.pgSchema,
		npmRegistryUrl: resolved.registry,
		source,
	});

	console.log(`\nScaffolded modular agent harness at: ${result.targetDir}`);
	console.log(`  Mode:         ${resolved.mode}`);
	if (resolved.mode !== "local-tui") {
		console.log(`  Storage:      ${resolved.storage}`);
	}
	console.log(`  Packages:     ${result.selectedPackages.join(", ")}`);
	console.log(`  Dependencies: ${Object.keys(result.externalDependencies).join(", ") || "(none)"}`);
	if (result.sqlFiles.length > 0) {
		console.log(`  SQL scripts:  ${result.sqlFiles.join(", ")}`);
	}

	if (resolved.install) {
		console.log("\nInstalling dependencies via npm (--ignore-scripts) and building...");
		execFileSync("npm", ["install", "--ignore-scripts"], { cwd: result.targetDir, stdio: "inherit" });
		execFileSync("npm", ["run", "check"], { cwd: result.targetDir, stdio: "inherit" });
		execFileSync("npm", ["run", "build"], { cwd: result.targetDir, stdio: "inherit" });
	} else {
		console.log(`\nNext steps:\n  cd ${result.targetDir}\n  npm install --ignore-scripts\n  npm run check && npm run build\n  npm start`);
	}
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
	void runCli(process.argv.slice(2)).catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	});
}
