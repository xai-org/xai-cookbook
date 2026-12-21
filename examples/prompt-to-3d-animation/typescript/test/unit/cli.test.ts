// The terminal command and the web server as a user starts them: what they print, and that nothing is
// asked of the API before a move is given. Each runs as its own process against the mock API.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startMock } from "../mock-grok.ts";

const APP = fileURLToPath(new URL("../..", import.meta.url));
const mock = await startMock({ video: "short" });
after(() => mock.close());

// The environment without any key the machine running the tests might have.
function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const clean = { ...process.env };
  delete clean.XAI_API_KEY;
  delete clean.GROK_API_KEY;
  return { ...clean, XAI_BASE_URL: mock.url, ...extra };
}

function run(script: string, args: string[], environment: NodeJS.ProcessEnv, timeoutMs = 60_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", script, ...args], { cwd: APP, env: environment });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${script} ${args.join(" ")} didn't exit in ${timeoutMs / 1000} s:\n${stdout}\n${stderr}`));
    }, timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

const cli = (args: string[], environment = env({ XAI_API_KEY: "mock-key" })) => run("src/index.ts", args, environment);
const STACK = /^\s+at |ERR_PARSE_ARGS|node:internal/m;

test("`npm start` with no move prints the usage and spends nothing", async () => {
  mock.setScenario("pass");
  for (const args of [[], [""], ["   "], ["--lite"], ["--in-place", "--retry"]]) {
    const { code, stdout, stderr } = await cli(args);
    assert.equal(code, 0, `${JSON.stringify(args)}: ${stderr}`);
    assert.match(stdout, /^Usage: npm start -- "<move>"/, JSON.stringify(args));
    assert.match(stdout, /--demo/);
    assert.doesNotMatch(stdout, /Move:/);
  }
  assert.equal(mock.state.requests.length, 0, "no request reached the API");
});

test("--help lists --retry as off by default and says runs are billed", async () => {
  const { code, stdout } = await cli(["--help"]);
  assert.equal(code, 0);
  assert.match(stdout, /--retry\s+If the check fails, film one more take \(bills a second video\)\. Off by default/);
  assert.match(stdout, /billed to your xAI key/);
});

test("an unknown flag or a flag without its value gets a short message and the usage, not a stack trace", async () => {
  mock.setScenario("pass");
  for (const [args, said] of [
    [["a wave", "--bogus"], /^Unknown option '--bogus'\./],
    [["a wave", "--seconds"], /^Option '--seconds <value>' argument missing/],
  ] as const) {
    const { code, stdout, stderr } = await cli([...args]);
    assert.equal(code, 2, stderr);
    assert.match(stderr, said);
    assert.match(stderr, /Usage: npm start/);
    assert.doesNotMatch(stderr, STACK);
    assert.equal(stdout, "");
  }
  assert.equal(mock.state.requests.length, 0);
});

test("with no key, a move stops before anything is asked of the API, and says where the key goes", async () => {
  mock.setScenario("pass");
  for (const args of [["a wave"], ["--demo"]]) {
    const { code, stderr } = await cli(args, env());
    assert.equal(code, 1);
    assert.match(stderr, /^No XAI_API_KEY is set\. Put it in .*\/\.env as XAI_API_KEY=your-key, or export it/);
    assert.doesNotMatch(stderr, STACK);
  }
  assert.equal(mock.state.requests.length, 0);
});

test("a move Grok declines ends with its message and what the plan cost", async () => {
  mock.setScenario("plan-declined");
  const { code, stdout, stderr } = await cli(["stabbing a man to death"]);
  assert.equal(code, 1);
  assert.match(stdout, /plan: \$0\.0\d\d/);
  assert.match(stderr, /Grok didn't write a video prompt for this move, which usually means it declined it/);
  assert.match(stderr, /^Spent: \$0\.0\d\d$/m);
  assert.doesNotMatch(stderr, STACK);
  assert.equal(mock.state.requests.filter((r) => r.path === "/v1/videos/generations").length, 0);
});

test("the web server says when the key is missing, and when its port is taken, without a stack trace", { timeout: 120_000 }, async () => {
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const port = (blocker.address() as { port: number }).port;
  try {
    const { code, stdout, stderr } = await run("src/server.ts", [], env({ PORT: String(port) }), 110_000);
    assert.equal(code, 1, stdout + stderr);
    assert.match(stderr, /No XAI_API_KEY is set, so runs will fail\. Put it in .*\/\.env as XAI_API_KEY=your-key/);
    assert.match(stderr, new RegExp(`Port ${port} is already in use\\. Stop whatever is using it, or pick another port: PORT=3001 npm run web`));
    assert.doesNotMatch(stderr, STACK);
    assert.doesNotMatch(stderr, /EADDRINUSE/);
  } finally {
    blocker.close();
  }
  const bad = await run("src/server.ts", [], env({ PORT: "web", XAI_API_KEY: "mock-key" }));
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /^PORT has to be a port number from 1 to 65535/);
});
