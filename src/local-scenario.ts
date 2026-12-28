import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  localnet,
  type ClusterThruputClientOptions,
} from "@thruputchain/client";
import { fixtureAccounts, type FixtureAccount } from "./fixtures.js";
import {
  launch,
  ownProcesses,
  stop,
  type NodeProcess,
} from "./node-process.js";
import {
  createScenario,
  type Scenario,
  type ScenarioOptions,
} from "./scenario.js";

/**
 * Runtime combination qualified by this testkit release.
 *
 * Each CLI runs only its own compatible devnode, so testkit uses the devnode
 * that the installed CLI selects. The CLI can be this version or newer. Another
 * devnode, or a newer CLI minor or major version, runs with a Node.js warning.
 * An older CLI, or a node with another wire-format major version, is rejected.
 */
export const LOCAL_RUNTIME = Object.freeze({
  cli: "0.50.0-rc.4",
  devnode: "0.1.38-rc.6",
  wireFormat: "14.12.0",
});
type LocalCluster = ReturnType<typeof localnet>;

/** SemVer core and prerelease identifiers; build metadata is ignored. */
type CliVersion = { core: number[]; prerelease: string[] };

// SemVer forbids leading zeroes in numeric prerelease identifiers, but not in
// build metadata.
const PRERELEASE_ID = String.raw`(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)`;
const CLI_VERSION = new RegExp(
  String.raw`^thruput (0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)` +
    String.raw`(?:-(${PRERELEASE_ID}(?:\.${PRERELEASE_ID})*))?` +
    String.raw`(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\s|$)`,
);

function parseVersion(version: string): CliVersion {
  const [core, prerelease] = version.split(/-(.*)/s, 2);
  return {
    core: core!.split(".").map(Number),
    prerelease: prerelease ? prerelease.split(".") : [],
  };
}

/** Orders two versions by SemVer precedence. A release sorts above its prereleases. */
function compareVersions(a: CliVersion, b: CliVersion): number {
  const core = a.core
    .map((value, index) => value - b.core[index]!)
    .find(Boolean);
  if (core) return core;
  if (!a.prerelease.length || !b.prerelease.length)
    return b.prerelease.length - a.prerelease.length;
  for (let i = 0; i < Math.min(a.prerelease.length, b.prerelease.length); i++) {
    const x = a.prerelease[i]!;
    const y = b.prerelease[i]!;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) - Number(y);
    // Numeric identifiers sort below alphanumeric ones.
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.prerelease.length - b.prerelease.length;
}

/**
 * Accept the qualified CLI or a newer one, ordered by SemVer precedence.
 * Releases with the qualified major and minor version are qualified; a
 * prerelease is qualified only if it is the pinned version. Other newer
 * versions run with a warning.
 */
export function checkCliVersion(
  output: string,
  qualifiedCli: string = LOCAL_RUNTIME.cli,
): {
  version: string;
  qualified: boolean;
} {
  const match = CLI_VERSION.exec(output.trim());
  if (!match)
    throw new Error(`Unrecognized Thruput CLI version: ${output.trim()}`);
  const version = `${match[1]}.${match[2]}.${match[3]}${match[4] ? `-${match[4]}` : ""}`;
  const found = parseVersion(version);
  const pinned = parseVersion(qualifiedCli);
  if (compareVersions(found, pinned) < 0)
    throw new Error(
      `Thruput CLI ${version} is older than the qualified ${qualifiedCli}`,
    );
  return {
    version,
    qualified:
      found.core[0] === pinned.core[0] &&
      found.core[1] === pinned.core[1] &&
      (!found.prerelease.length || version === qualifiedCli),
  };
}

/** The devnode version that this CLI selects by default. */
export function parseDefaultDevnode(output: string): string {
  const report = JSON.parse(output);
  const version = report?.data?.defaultVersion;
  if (report?.ok !== true || typeof version !== "string" || !version)
    throw new Error("The CLI did not report a default devnode version");
  return version;
}

/** Same major version, so the node speaks a wire format this testkit supports. */
export function checkWireFormat(wireFormat: string): void {
  const [major] = wireFormat.split(".");
  const [qualified] = LOCAL_RUNTIME.wireFormat.split(".");
  if (major !== qualified)
    throw new Error(
      `Node wire format ${wireFormat} is not supported; testkit supports ${qualified}.x`,
    );
}

/** Configuration for an isolated Linux node with explicit genesis funding. */
export interface LocalScenarioOptions<TName extends string = string> {
  /** Public test seed. These repeatable accounts are for disposable local nodes. */
  readonly seed: string;
  /** Named allocations. The seed and each name determine its test account. */
  readonly accounts: Readonly<Record<TName, FixtureAccount>>;
  /** Installed CLI executable. Defaults to thruput on PATH. */
  readonly cli?: string;
  /** Parent for a unique private directory. Defaults to the OS temporary directory. */
  readonly directory?: string;
  /** Preserve state and logs after close, including failed startup. */
  readonly keepDirectory?: boolean;
  /** Separate durable run directory; never removed with the managed node. */
  readonly runDirectory?: string;
  /** Includes runtime installation and RPC discovery. Defaults to 120 seconds. */
  readonly startupTimeoutMs?: number;
  /** Cancellation closes the node even if the workflow is still running. */
  readonly signal?: AbortSignal;
  /** Defaults to instant. Manual block production is not supported. */
  readonly blockDriver?: "instant" | "interval";
  /**
   * RAM database capacity for the devnode, in bytes. The devnode reserves it
   * at startup, and its default (15 GiB with devnode 0.1.38-rc.6) does not fit on
   * small machines such as GitHub's `ubuntu-latest` runners. 1 GiB is enough for most test
   * workflows. Defaults to the devnode's own default.
   */
  readonly ramDatabaseBytes?: number;
  readonly requiredMethods?: ClusterThruputClientOptions<LocalCluster>["requiredMethods"];
  readonly onSigned?: ScenarioOptions<LocalCluster, TName>["onSigned"];
}

/** A scenario that owns its node process, temporary state, and fixture accounts. */
export interface LocalScenario<TName extends string = string> extends Scenario<
  LocalCluster,
  TName
> {
  readonly local: {
    readonly directory: string;
    readonly rpcUrl: string;
    /** Runtime versions observed at startup. */
    readonly runtime: {
      readonly cli: string;
      readonly devnode: string;
      readonly wireFormat: string;
    };
    readonly capabilities: {
      readonly genesisAccounts: true;
      readonly blockDriver: "instant" | "interval";
      readonly manualBlocks: false;
      readonly snapshots: false;
    };
  };
}

/**
 * Start an isolated Linux node with explicit, deterministic genesis accounts.
 *
 * Requires the CLI version in {@link LOCAL_RUNTIME}, or a newer one, on PATH
 * or as an explicit `cli` executable. Startup checks runtime and network identity. Each scenario
 * uses its own directory and ports. Close the returned scenario in `finally`,
 * or use {@link withLocalScenario} for callback-scoped cleanup.
 */
export async function createLocalScenario<TName extends string>(
  options: LocalScenarioOptions<TName>,
): Promise<LocalScenario<TName>> {
  if (process.platform !== "linux")
    throw new Error("Managed local scenarios require Linux");
  const blockDriver = options.blockDriver ?? "instant";
  if (blockDriver !== "instant" && blockDriver !== "interval")
    throw new Error(`Unsupported block driver: ${blockDriver}`);
  const ramDatabaseBytes = options.ramDatabaseBytes;
  if (
    ramDatabaseBytes !== undefined &&
    (!Number.isSafeInteger(ramDatabaseBytes) || ramDatabaseBytes <= 0)
  )
    throw new Error("ramDatabaseBytes must be a positive safe integer");
  const timeout = options.startupTimeoutMs ?? 120_000;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2147483647)
    throw new Error("startupTimeoutMs must be a positive timer duration");
  options.signal?.throwIfAborted();
  const { accounts, allocations } = fixtureAccounts(
    options.seed,
    options.accounts,
  );
  const cli = options.cli?.includes("/")
    ? resolve(options.cli)
    : (options.cli ?? "thruput");
  const directory = await mkdtemp(
    join(resolve(options.directory ?? tmpdir()), "thruput-testkit-"),
  );
  const controller = new AbortController();
  const signal = controller.signal;
  const tasks: NodeProcess[] = [];
  let scenario: Scenario<LocalCluster, TName> | undefined;
  let finishStartup!: () => void;
  const started = new Promise<void>((resolve) => {
    finishStartup = resolve;
  });
  let closing: Promise<void> | undefined;
  let cleanupError: unknown;
  const unregister = ownProcesses(close);
  const onAbort = () => {
    void close(options.signal?.reason).catch((error: unknown) => {
      cleanupError = error;
    });
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  const timer = setTimeout(
    () =>
      controller.abort(
        new Error(`Local node startup timed out after ${timeout}ms`),
      ),
    timeout,
  );

  function close(
    reason = new Error("Local scenario is closed"),
  ): Promise<void> {
    controller.abort(reason);
    closing ??= (async () => {
      await started;
      const errors: unknown[] = [];
      try {
        await scenario?.close();
        for (const task of [...tasks].reverse()) {
          try {
            await stop(task);
          } catch (error) {
            errors.push(error);
          }
        }
        if (!options.keepDirectory && !errors.length)
          await rm(directory, { recursive: true, force: true });
      } finally {
        unregister();
        options.signal?.removeEventListener("abort", onAbort);
      }
      if (errors.length)
        throw new AggregateError(
          errors,
          `Local node cleanup failed; logs: ${directory}`,
        );
    })();
    return closing;
  }

  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("THRUPUT_") ||
      key.startsWith("GROUNDHOG_") ||
      key === "HOGD_PROTOCOL_OVERRIDE"
    )
      delete env[key];
  }
  // User configuration cannot change the node. The CLI's verified, locked
  // toolchain cache is shared, so each devnode version is downloaded once.
  env.XDG_CONFIG_HOME = join(directory, "config");
  env.XDG_DATA_HOME = join(directory, "data");
  function start(args: string[], label: string) {
    signal.throwIfAborted();
    const task = launch(cli, args, directory, env, label);
    tasks.push(task);
    return task;
  }
  async function run(args: string[], label: string) {
    const task = start(args, label);
    while (!task.exited) await sleep(25, undefined, { signal });
    signal.throwIfAborted();
    if (task.child.exitCode !== 0) throw task.result;
    return readFile(join(directory, `${label}.stdout.log`), "utf8");
  }

  try {
    let local: LocalScenario<TName>["local"];
    try {
      const cliVersion = checkCliVersion(await run(["--version"], "version"));
      // Each CLI supports only its own devnode protocol, so use the CLI's choice.
      const devnode = parseDefaultDevnode(
        await run(["--json", "toolchain", "list"], "toolchain"),
      );
      if (!cliVersion.qualified || devnode !== LOCAL_RUNTIME.devnode)
        process.emitWarning(
          `Thruput CLI ${cliVersion.version} with devnode ${devnode} is not the qualified CLI ${LOCAL_RUNTIME.cli} with devnode ${LOCAL_RUNTIME.devnode}`,
          { code: "THRUPUT_TESTKIT_UNQUALIFIED_CLI" },
        );
      await mkdir(env.XDG_CONFIG_HOME, { recursive: true });
      await writeFile(
        join(directory, "allocations.json"),
        JSON.stringify(allocations),
        { mode: 0o600 },
      );
      await run(["--json", "toolchain", "install", devnode], "install");
      const node = start(
        [
          "--json",
          "node",
          "--host",
          "127.0.0.1",
          "--port",
          "0",
          "--hog-devnode-version",
          devnode,
          "--offline",
          "--startup-timeout-secs",
          "45",
          "--block-driver",
          blockDriver,
          "--data-dir",
          join(directory, "node"),
          "--bootstrap-accounts",
          join(directory, "allocations.json"),
          ...(ramDatabaseBytes === undefined
            ? []
            : ["--ramdb-bytes", String(ramDatabaseBytes)]),
        ],
        "node",
      );
      let rpcUrl: string;
      while (true) {
        signal.throwIfAborted();
        if (node.exited) throw node.result;
        const text = await readFile(join(directory, "node.stdout.log"), "utf8");
        const end = text.indexOf("\n");
        if (end !== -1) {
          const report = JSON.parse(text.slice(0, end));
          if (
            report?.ok !== true ||
            report.command !== "node" ||
            report.data?.schemaVersion !== 5
          )
            throw new Error("Invalid node startup report");
          const url = new URL(report.data.rpcUrl);
          if (
            url.protocol !== "http:" ||
            url.hostname !== "127.0.0.1" ||
            !url.port ||
            url.username ||
            url.password
          )
            throw new Error("Node must report a loopback RPC URL");
          rpcUrl = url.href;
          break;
        }
        await sleep(50, undefined, { signal });
      }
      void node.done
        .then(() => close(node.result))
        .catch((error: unknown) => {
          cleanupError = error;
        });
      scenario = await createScenario({
        network: {
          cluster: localnet({ rpcUrl }),
          signal,
          requiredMethods: options.requiredMethods,
        },
        accounts,
        runDirectory: options.runDirectory,
        onSigned: options.onSigned,
      });
      const versionInfo = await scenario.client.getVersionInfo({}, { signal });
      if (versionInfo.implementation !== cliVersion.version)
        throw new Error(
          `Serving runtime ${versionInfo.implementation} does not match CLI ${cliVersion.version}`,
        );
      checkWireFormat(versionInfo.wireFormat);
      signal.throwIfAborted();
      local = Object.freeze({
        directory,
        rpcUrl,
        runtime: Object.freeze({
          cli: cliVersion.version,
          devnode,
          wireFormat: versionInfo.wireFormat,
        }),
        capabilities: Object.freeze({
          genesisAccounts: true,
          blockDriver,
          manualBlocks: false,
          snapshots: false,
        }),
      });
    } finally {
      clearTimeout(timer);
      finishStartup();
    }
    return Object.freeze({
      ...scenario!,
      get confirmedHeight() {
        return scenario!.confirmedHeight;
      },
      local,
      close: () => close(),
    });
  } catch (error) {
    let diagnostics = "";
    for (const label of ["install", "node"])
      diagnostics += await readFile(
        join(directory, `${label}.stderr.log`),
        "utf8",
      ).then(
        (text) => text.slice(-4096),
        () => "",
      );
    try {
      await close();
    } catch (failure) {
      cleanupError = failure;
    }
    if (cleanupError)
      throw new AggregateError(
        [error, cleanupError],
        `Local scenario failed; logs: ${directory}`,
      );
    throw new Error(
      `Local scenario startup failed${options.keepDirectory ? `; logs: ${directory}` : ""}${diagnostics ? `\n${diagnostics}` : ""}`,
      { cause: error },
    );
  }
}

/**
 * Run a local workflow and await owned-node cleanup on every exit path.
 *
 * Account allocations use raw native-token units; account storage consumes part
 * of each allocation. Seeded accounts are for disposable test networks.
 *
 * @example
 * ```ts
 * import { withLocalScenario } from "@thruputchain/testkit";
 *
 * await withLocalScenario({
 *   seed: "example",
 *   accounts: { alice: { initialStorageTokens: 1_000_000_000n } },
 * }, async (scenario) => {
 *   console.log(await scenario.actor("alice").wallet.getBalance());
 * });
 * ```
 */
export async function withLocalScenario<TName extends string, TResult>(
  options: LocalScenarioOptions<TName>,
  run: (scenario: LocalScenario<TName>) => Promise<TResult>,
): Promise<TResult> {
  const scenario = await createLocalScenario(options);
  let result: TResult;
  try {
    result = await run(scenario);
  } catch (error) {
    try {
      await scenario.close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Local workflow and cleanup failed",
      );
    }
    throw error;
  }
  await scenario.close();
  return result;
}
