import { jest, describe, it, expect } from "@jest/globals";
import type { ChildProcess } from "child_process";
import * as os from "os";
import * as path from "path";

const coreGetInputMock = jest.fn(() => "") as unknown as jest.MockedFunction<
  (name: string) => string
>;
const coreSetOutputMock = jest.fn() as unknown as jest.MockedFunction<
  (name: string, value: string) => void
>;
const coreSetFailedMock = jest.fn() as unknown as jest.MockedFunction<
  (message: string) => void
>;
const coreInfoMock = jest.fn() as unknown as jest.MockedFunction<
  (message: string) => void
>;
const coreWarningMock = jest.fn() as unknown as jest.MockedFunction<
  (message: string) => void
>;
const coreErrorMock = jest.fn() as unknown as jest.MockedFunction<
  (message: string) => void
>;
const coreAddPathMock = jest.fn() as unknown as jest.MockedFunction<
  (path: string) => void
>;
const coreSaveStateMock = jest.fn() as unknown as jest.MockedFunction<
  (name: string, value: string) => void
>;

jest.unstable_mockModule("@actions/core", () => ({
  getInput: coreGetInputMock,
  setOutput: coreSetOutputMock,
  setFailed: coreSetFailedMock,
  info: coreInfoMock,
  warning: coreWarningMock,
  error: coreErrorMock,
  addPath: coreAddPathMock,
  saveState: coreSaveStateMock,
}));

type MockExecListeners = {
  stdout?: (data: Buffer) => void;
  stderr?: (data: Buffer) => void;
};

type MockExecOptions = {
  env?: Record<string, string | undefined>;
  ignoreReturnCode?: boolean;
  silent?: boolean;
  listeners?: MockExecListeners;
};

const execMock = jest.fn() as unknown as jest.MockedFunction<
  (
    commandLine: string,
    args?: string[],
    options?: MockExecOptions,
  ) => Promise<number>
>;

jest.unstable_mockModule("@actions/exec", () => ({
  exec: execMock,
}));

type MockSpawnOptions = {
  env?: Record<string, string | undefined>;
};

const spawnMock = jest.fn() as unknown as jest.MockedFunction<
  (command: string, args: string[], options: MockSpawnOptions) => ChildProcess
>;

spawnMock.mockReturnValue({
  killed: false,
  exitCode: null,
  pid: 123,
  unref: jest.fn(),
} as unknown as ChildProcess);

const fsOpenSyncMock = jest.fn(() => 1);
const fsCloseSyncMock = jest.fn();
const fsExistsSyncMock = jest.fn(() => false);
const fsReadFileSyncMock = jest.fn(() => "");
const fsWriteFileSyncMock = jest.fn();

jest.unstable_mockModule("fs", () => ({
  openSync: fsOpenSyncMock,
  closeSync: fsCloseSyncMock,
  existsSync: fsExistsSyncMock,
  readFileSync: fsReadFileSyncMock,
  writeFileSync: fsWriteFileSyncMock,
}));

jest.unstable_mockModule("child_process", () => ({
  spawn: spawnMock,
}));

const fetchMock = jest.fn() as unknown as jest.MockedFunction<typeof fetch>;

// `src/index.ts` calls `run()` unconditionally at module load. With `@actions/core.getInput`
// mocked to return "" for every input, `run()` takes the `getLatestVersion()` branch on import;
// this default rejection makes that background call fail fast without touching the network,
// leaving the mock's queued `mockResolvedValueOnce` responses below reserved for each test's
// own explicit `getLatestVersion()` call.
fetchMock.mockRejectedValue(new Error("network disabled in tests"));
global.fetch = fetchMock;

const {
  getLatestVersion,
  installBubblewrapIfAptAvailable,
  installVorpal,
  startVorpal,
} = await import("./index.js");

function mockJsonResponse(overrides: {
  ok?: boolean;
  status?: number;
  statusText?: string;
  body?: unknown;
}): Response {
  const { ok = true, status = 200, statusText = "OK", body = {} } = overrides;

  return {
    ok,
    status,
    statusText,
    json: async () => body,
  } as unknown as Response;
}

function replaceAwsEnvironment(
  values: Record<string, string | undefined>,
): () => void {
  const previousValues = new Map<string, string | undefined>();

  for (const [name, value] of Object.entries(values)) {
    previousValues.set(name, process.env[name]);

    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  return () => {
    for (const [name, value] of previousValues) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  };
}

async function startS3WithEnvironment(
  values: Record<string, string | undefined>,
): Promise<MockSpawnOptions> {
  const restoreEnvironment = replaceAwsEnvironment(values);
  spawnMock.mockClear();
  fsOpenSyncMock.mockClear();
  jest.useFakeTimers();

  try {
    const start = startVorpal(
      "s3",
      "altf4llc-vorpal-registry",
      "",
      "agent,registry,worker",
    );
    await jest.advanceTimersByTimeAsync(2000);
    await jest.advanceTimersByTimeAsync(500);
    await start;

    return spawnMock.mock.calls[0]?.[2] ?? {};
  } finally {
    jest.useRealTimers();
    restoreEnvironment();
  }
}

const containerCredentialEnvironment = {
  AWS_DEFAULT_REGION: "us-west-2",
  AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials",
  AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE:
    "/var/run/secrets/pods.amazonaws.com/serviceaccount/token",
};

describe("getLatestVersion", () => {
  it("resolves to the tag_name from a valid GitHub release response", async () => {
    fetchMock.mockResolvedValueOnce(
      mockJsonResponse({ body: { tag_name: "v1.2.3" } }),
    );

    await expect(getLatestVersion()).resolves.toBe("v1.2.3");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/repos/ALT-F4-LLC/vorpal/releases/latest",
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: "application/vnd.github+json",
        }),
      }),
    );
  });

  it.each([
    ["missing", {}],
    ["empty", { tag_name: "" }],
  ])("throws when tag_name is %s", async (_label, body) => {
    fetchMock.mockResolvedValueOnce(mockJsonResponse({ body }));

    await expect(getLatestVersion()).rejects.toThrow(
      "Unexpected GitHub API response: missing tag_name",
    );
  });

  it("throws with the HTTP status reflected when the response is not ok", async () => {
    fetchMock.mockResolvedValueOnce(
      mockJsonResponse({ ok: false, status: 403, statusText: "Forbidden" }),
    );

    await expect(getLatestVersion()).rejects.toThrow(
      "GitHub API returned 403 Forbidden",
    );
  });

  it("throws when tag_name does not match the expected version format", async () => {
    fetchMock.mockResolvedValueOnce(
      mockJsonResponse({ body: { tag_name: "not-a-version" } }),
    );

    await expect(getLatestVersion()).rejects.toThrow(
      "does not match expected version format",
    );
  });
});

describe("installBubblewrapIfAptAvailable", () => {
  it("installs bubblewrap and libatomic1 in the same apt-get call", async () => {
    execMock
      .mockResolvedValueOnce(0) // apt-get --version
      .mockResolvedValueOnce(0) // apt-get update
      .mockResolvedValueOnce(0); // apt-get install

    await installBubblewrapIfAptAvailable();

    expect(execMock).toHaveBeenCalledTimes(3);
    expect(execMock).toHaveBeenNthCalledWith(2, "sudo", ["apt-get", "update"]);
    expect(execMock).toHaveBeenNthCalledWith(3, "sudo", [
      "apt-get",
      "install",
      "-y",
      "bubblewrap",
      "libatomic1",
    ]);
  });

  it("skips installing packages when neither apt command is available", async () => {
    execMock.mockResolvedValueOnce(1).mockResolvedValueOnce(1);

    await installBubblewrapIfAptAvailable();

    expect(execMock).toHaveBeenCalledTimes(2);
    expect(execMock).toHaveBeenLastCalledWith("apt", ["--version"], {
      silent: true,
      ignoreReturnCode: true,
    });
    expect(coreInfoMock).toHaveBeenCalledWith(
      "apt/apt-get not available; skipping bubblewrap and libatomic1 install.",
    );
  });

  it("warns and continues when package installation fails", async () => {
    execMock
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0)
      .mockRejectedValueOnce(new Error("apt failed"));

    await installBubblewrapIfAptAvailable();

    expect(coreWarningMock).toHaveBeenCalledWith(
      "bubblewrap and libatomic1 install via apt skipped due to error: apt failed",
    );
  });
});

describe("installVorpal (download path attestation verification)", () => {
  const token = "test-github-token";

  function queueHappyPathExec(): void {
    execMock
      .mockResolvedValueOnce(0) // curl
      .mockResolvedValueOnce(0) // tar
      .mockResolvedValueOnce(0) // gh --version
      .mockResolvedValueOnce(0) // gh attestation verify
      .mockResolvedValueOnce(0) // rm
      .mockResolvedValueOnce(0) // mkdir
      .mockResolvedValueOnce(0) // mv
      .mockResolvedValueOnce(0); // chmod
  }

  function calledCommands(): string[] {
    return execMock.mock.calls.map((call) => call[0] as string);
  }

  function findVerifyCall() {
    return execMock.mock.calls.find(
      (call) =>
        call[0] === "gh" && (call[1] as string[])?.[0] === "attestation",
    );
  }

  it("verifies the extracted binary's attestation between tar and chmod, then adds the binary to PATH", async () => {
    queueHappyPathExec();

    await installVorpal("0.4.0", false, token);

    const curlCall = execMock.mock.calls.find((call) => call[0] === "curl");

    expect(curlCall?.[1]).toEqual(
      expect.arrayContaining([
        "--fail",
        "--show-error",
        "--retry",
        "3",
        "--retry-delay",
        "1",
      ]),
    );
    expect(calledCommands()).toEqual([
      "curl",
      "tar",
      "gh",
      "gh",
      "rm",
      "mkdir",
      "mv",
      "chmod",
    ]);

    const tarIndex = calledCommands().indexOf("tar");
    const verifyIndex = execMock.mock.calls.findIndex(
      (call) =>
        call[0] === "gh" && (call[1] as string[])?.[0] === "attestation",
    );
    const chmodIndex = calledCommands().indexOf("chmod");

    expect(tarIndex).toBeLessThan(verifyIndex);
    expect(verifyIndex).toBeLessThan(chmodIndex);

    const chmodCall = execMock.mock.calls.find((call) => call[0] === "chmod");

    expect(chmodCall?.[1]).toEqual([
      "+x",
      path.join(os.homedir(), ".vorpal", "bin", "vorpal"),
    ]);
    expect(coreAddPathMock).toHaveBeenCalledWith(
      path.join(os.homedir(), ".vorpal", "bin"),
    );
    expect(coreInfoMock).toHaveBeenCalledWith(
      expect.stringContaining("Verified Vorpal"),
    );
  });

  it("does not extract the release asset when curl reports a failed download", async () => {
    execMock.mockRejectedValueOnce(new Error("curl returned HTTP 503"));

    await expect(installVorpal("0.4.0", false, token)).rejects.toThrow(
      "curl returned HTTP 503",
    );

    expect(calledCommands()).toEqual(["curl"]);
  });

  it("pins verification to --repo ALT-F4-LLC/vorpal --signer-workflow ALT-F4-LLC/vorpal/.github/workflows/vorpal.yaml", async () => {
    queueHappyPathExec();

    await installVorpal("0.4.0", false, token);

    const verifyCall = findVerifyCall();

    expect(verifyCall).toBeDefined();
    expect(verifyCall?.[1]).toEqual([
      "attestation",
      "verify",
      "vorpal",
      "--repo",
      "ALT-F4-LLC/vorpal",
      "--signer-workflow",
      "ALT-F4-LLC/vorpal/.github/workflows/vorpal.yaml",
    ]);
  });

  it("sets GH_TOKEN in the verify call's child env by merging into process.env, not replacing it", async () => {
    queueHappyPathExec();

    await installVorpal("0.4.0", false, token);

    const options = findVerifyCall()?.[2] as MockExecOptions;

    expect(options.env).toMatchObject({ ...process.env, GH_TOKEN: token });
    expect(options.env?.PATH).toBe(process.env.PATH);
  });

  it("throws naming the failure class and never chmods or adds to PATH on a generic verification failure (tamper)", async () => {
    execMock
      .mockResolvedValueOnce(0) // curl
      .mockResolvedValueOnce(0) // tar
      .mockResolvedValueOnce(0) // gh --version
      .mockImplementationOnce((_cmd, _args, options) => {
        options?.listeners?.stderr?.(
          Buffer.from("Loaded digest sha256:abc\nNo matching signatures\n"),
        );
        return Promise.resolve(1);
      });

    await expect(installVorpal("0.4.0", false, token)).rejects.toThrow(
      "attestation verification failed",
    );

    expect(calledCommands()).not.toContain("chmod");
    expect(coreAddPathMock).not.toHaveBeenCalled();
  });

  it("throws a 'no attestation found' error when gh reports HTTP 404 (AB-2)", async () => {
    execMock
      .mockResolvedValueOnce(0) // curl
      .mockResolvedValueOnce(0) // tar
      .mockResolvedValueOnce(0) // gh --version
      .mockImplementationOnce((_cmd, _args, options) => {
        options?.listeners?.stderr?.(
          Buffer.from(
            "could not find a matching attestation, GitHub API returned HTTP 404",
          ),
        );
        return Promise.resolve(1);
      });

    await expect(installVorpal("0.2.0", false, token)).rejects.toThrow(
      "no attestation found",
    );

    expect(calledCommands()).not.toContain("chmod");
    expect(coreAddPathMock).not.toHaveBeenCalled();
  });

  it("throws an 'authentication failed' error when gh reports HTTP 401 (unauthenticated)", async () => {
    execMock
      .mockResolvedValueOnce(0) // curl
      .mockResolvedValueOnce(0) // tar
      .mockResolvedValueOnce(0) // gh --version
      .mockImplementationOnce((_cmd, _args, options) => {
        options?.listeners?.stderr?.(
          Buffer.from("GitHub API returned HTTP 401"),
        );
        return Promise.resolve(1);
      });

    await expect(installVorpal("0.4.0", false, token)).rejects.toThrow(
      "authentication failed",
    );

    expect(calledCommands()).not.toContain("chmod");
    expect(coreAddPathMock).not.toHaveBeenCalled();
  });

  it("throws a 'signer identity mismatch' error when gh reports a wrong-issuer verification (AB-3)", async () => {
    execMock
      .mockResolvedValueOnce(0) // curl
      .mockResolvedValueOnce(0) // tar
      .mockResolvedValueOnce(0) // gh --version
      .mockImplementationOnce((_cmd, _args, options) => {
        options?.listeners?.stderr?.(
          Buffer.from('verifying with issuer "sigstore.dev"'),
        );
        return Promise.resolve(1);
      });

    await expect(installVorpal("0.4.0", false, token)).rejects.toThrow(
      "signer identity mismatch",
    );

    expect(calledCommands()).not.toContain("chmod");
    expect(coreAddPathMock).not.toHaveBeenCalled();
  });

  it("throws an 'attestation service unreachable' error on a network failure (AB-7)", async () => {
    execMock
      .mockResolvedValueOnce(0) // curl
      .mockResolvedValueOnce(0) // tar
      .mockResolvedValueOnce(0) // gh --version
      .mockImplementationOnce((_cmd, _args, options) => {
        options?.listeners?.stderr?.(
          Buffer.from("could not resolve host: api.github.com"),
        );
        return Promise.resolve(1);
      });

    await expect(installVorpal("0.4.0", false, token)).rejects.toThrow(
      "attestation service unreachable",
    );

    expect(calledCommands()).not.toContain("chmod");
    expect(coreAddPathMock).not.toHaveBeenCalled();
  });

  it("throws 'gh CLI not found' and never attempts verification when gh --version returns non-zero (AB-5)", async () => {
    execMock
      .mockResolvedValueOnce(0) // curl
      .mockResolvedValueOnce(0) // tar
      .mockResolvedValueOnce(1); // gh --version fails (non-zero)

    await expect(installVorpal("0.4.0", false, token)).rejects.toThrow(
      "gh CLI not found",
    );

    expect(findVerifyCall()).toBeUndefined();
    expect(calledCommands()).not.toContain("chmod");
    expect(coreAddPathMock).not.toHaveBeenCalled();
  });

  it("throws 'gh CLI not found' when gh --version rejects (real io.which ENOENT path) (AB-5)", async () => {
    execMock
      .mockResolvedValueOnce(0) // curl
      .mockResolvedValueOnce(0) // tar
      .mockRejectedValueOnce(new Error("Unable to locate executable file: gh")); // gh --version rejects (ENOENT)

    await expect(installVorpal("0.4.0", false, token)).rejects.toThrow(
      "gh CLI not found",
    );

    expect(findVerifyCall()).toBeUndefined();
    expect(calledCommands()).not.toContain("chmod");
    expect(coreAddPathMock).not.toHaveBeenCalled();
  });

  it("does not fall through to chmod on a tampered-binary exit (AB-1 / AB-4 fail-open guard)", async () => {
    execMock
      .mockResolvedValueOnce(0) // curl
      .mockResolvedValueOnce(0) // tar
      .mockResolvedValueOnce(0) // gh --version
      .mockResolvedValueOnce(1); // gh attestation verify: tampered binary, exit 1

    await expect(installVorpal("0.4.0", false, token)).rejects.toThrow();

    expect(calledCommands()).not.toContain("chmod");
    expect(coreAddPathMock).not.toHaveBeenCalled();
  });

  it("never echoes the token in a thrown error message or any core log line", async () => {
    const secretToken = "ghp_super-secret-value";

    execMock
      .mockResolvedValueOnce(0) // curl
      .mockResolvedValueOnce(0) // tar
      .mockResolvedValueOnce(0) // gh --version
      .mockResolvedValueOnce(1); // gh attestation verify fails, no captured output

    let thrown: unknown;

    try {
      await installVorpal("0.4.0", false, secretToken);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).not.toContain(secretToken);

    const allCoreMessages = [
      ...coreInfoMock.mock.calls.map((call) => String(call[0])),
      ...coreWarningMock.mock.calls.map((call) => String(call[0])),
      ...coreErrorMock.mock.calls.map((call) => String(call[0])),
    ];

    for (const message of allCoreMessages) {
      expect(message).not.toContain(secretToken);
    }
  });
});

describe("startVorpal (S3 credential providers)", () => {
  it("starts with Pod Identity container credentials and no static keys", async () => {
    const options = await startS3WithEnvironment({
      ...containerCredentialEnvironment,
      AWS_ACCESS_KEY_ID: undefined,
      AWS_SECRET_ACCESS_KEY: undefined,
      AWS_SESSION_TOKEN: undefined,
    });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(options.env).toMatchObject(containerCredentialEnvironment);
    expect(options.env).not.toHaveProperty("AWS_ACCESS_KEY_ID");
    expect(options.env).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    expect(options.env).not.toHaveProperty("AWS_SESSION_TOKEN");
  });

  it("isolates OIDC environment credentials from the registry service", async () => {
    const options = await startS3WithEnvironment({
      ...containerCredentialEnvironment,
      AWS_ACCESS_KEY_ID: "oidc-access-key",
      AWS_SECRET_ACCESS_KEY: "oidc-secret-key",
      AWS_SESSION_TOKEN: "oidc-session-token",
    });

    expect(options.env).toMatchObject(containerCredentialEnvironment);
    expect(options.env).not.toHaveProperty("AWS_ACCESS_KEY_ID");
    expect(options.env).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    expect(options.env).not.toHaveProperty("AWS_SESSION_TOKEN");
  });

  it("isolates web identity and profile credentials from Pod Identity", async () => {
    const options = await startS3WithEnvironment({
      ...containerCredentialEnvironment,
      AWS_ACCESS_KEY_ID: "oidc-access-key",
      AWS_SECRET_ACCESS_KEY: "oidc-secret-key",
      AWS_SESSION_TOKEN: "oidc-session-token",
      AWS_WEB_IDENTITY_TOKEN_FILE:
        "/var/run/secrets/eks.amazonaws.com/serviceaccount/token",
      AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/irsa-role",
      AWS_ROLE_SESSION_NAME: "github-actions",
      AWS_PROFILE: "custom-profile",
      AWS_DEFAULT_PROFILE: "default-profile",
      AWS_CONFIG_FILE: "/runner/.aws/config",
      AWS_SHARED_CREDENTIALS_FILE: "/runner/.aws/credentials",
    });

    expect(options.env).toMatchObject({
      ...containerCredentialEnvironment,
      AWS_CONFIG_FILE: os.devNull,
      AWS_SHARED_CREDENTIALS_FILE: os.devNull,
    });
    for (const name of [
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "AWS_WEB_IDENTITY_TOKEN_FILE",
      "AWS_ROLE_ARN",
      "AWS_ROLE_SESSION_NAME",
      "AWS_PROFILE",
      "AWS_DEFAULT_PROFILE",
    ]) {
      expect(options.env).not.toHaveProperty(name);
    }
  });

  it("preserves static-key compatibility when container credentials are absent", async () => {
    const options = await startS3WithEnvironment({
      AWS_DEFAULT_REGION: "us-west-2",
      AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined,
      AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: undefined,
      AWS_ACCESS_KEY_ID: "static-access-key",
      AWS_SECRET_ACCESS_KEY: "static-secret-key",
      AWS_SESSION_TOKEN: "static-session-token",
    });

    expect(options.env).toMatchObject({
      AWS_DEFAULT_REGION: "us-west-2",
      AWS_ACCESS_KEY_ID: "static-access-key",
      AWS_SECRET_ACCESS_KEY: "static-secret-key",
      AWS_SESSION_TOKEN: "static-session-token",
    });
  });

  it("accepts AWS_REGION without AWS_DEFAULT_REGION", async () => {
    const options = await startS3WithEnvironment({
      AWS_REGION: "us-west-2",
      AWS_DEFAULT_REGION: undefined,
      AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined,
      AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: undefined,
      AWS_ACCESS_KEY_ID: "static-access-key",
      AWS_SECRET_ACCESS_KEY: "static-secret-key",
      AWS_SESSION_TOKEN: undefined,
    });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(options.env).toMatchObject({
      AWS_REGION: "us-west-2",
      AWS_ACCESS_KEY_ID: "static-access-key",
      AWS_SECRET_ACCESS_KEY: "static-secret-key",
    });
    expect(options.env).not.toHaveProperty("AWS_DEFAULT_REGION");
  });

  it("requires a static or container credential provider", async () => {
    const restoreEnvironment = replaceAwsEnvironment({
      AWS_DEFAULT_REGION: "us-west-2",
      AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined,
      AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: undefined,
      AWS_ACCESS_KEY_ID: undefined,
      AWS_SECRET_ACCESS_KEY: undefined,
      AWS_SESSION_TOKEN: undefined,
    });
    spawnMock.mockClear();

    try {
      await expect(
        startVorpal(
          "s3",
          "altf4llc-vorpal-registry",
          "",
          "agent,registry,worker",
        ),
      ).rejects.toThrow(
        "AWS_ACCESS_KEY_ID environment variable is required when using s3 backend",
      );
      expect(spawnMock).not.toHaveBeenCalled();
    } finally {
      restoreEnvironment();
    }
  });
});
