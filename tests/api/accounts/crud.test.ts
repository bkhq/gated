import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { ProcessManager, type GatedProcess } from "../../helpers/process-manager";
import { waitPort } from "../../helpers/util";
import { randomUUID } from "crypto";

// Account endpoints have no helper in the shared AdminClient, so we talk
// to /admin/api directly with the admin token, mirroring sql-console.test.ts.
const ADMIN_TOKEN = "token-value";

async function adminReq(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}/admin/api${path}`, {
    method,
    headers: {
      "X-Gated-Token": ADMIN_TOKEN,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    tls: { rejectUnauthorized: false },
  } as any);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

// An ssh-password account is compatible with an SSH target, which lets us
// exercise the references / referenced-delete behavior without an upstream.
function sshPasswordCredentials(password: string): any {
  return { kind: "ssh-password", username: "deploy", password };
}

describe("API Accounts - CRUD + reveal + references", () => {
  let processes: ProcessManager;
  let wg: GatedProcess;
  let url: string;
  const timeout = Number(process.env.TIMEOUT || 10);

  beforeAll(async () => {
    processes = new ProcessManager(timeout);
    wg = await processes.startWg();
    await waitPort(wg.httpPort, { recv: false, process: wg.process });
    url = `https://localhost:${wg.httpPort}`;
  });

  afterAll(async () => {
    await processes.stop();
  });

  test("create / validation / conflict", async () => {
    const name = `acct-${randomUUID()}`;
    const created = await adminReq(url, "POST", "/accounts", {
      kind: "ssh-password",
      name,
      description: "ssh deploy account",
      credentials: sshPasswordCredentials("s3cret"),
      tags: ["prod", "ssh"],
    });
    expect(created.status).toBe(201);
    expect(created.body.id).toBeTruthy();
    expect(created.body.kind).toBe("ssh-password");
    expect(created.body.name).toBe(name);
    expect(created.body.reference_count).toBe(0);
    expect(created.body.tags).toEqual(["prod", "ssh"]);

    // Empty name -> 400.
    const empty = await adminReq(url, "POST", "/accounts", {
      kind: "ssh-password",
      name: "   ",
      credentials: sshPasswordCredentials("x"),
    });
    expect(empty.status).toBe(400);

    // Credentials that don't match the kind -> 422.
    const badCreds = await adminReq(url, "POST", "/accounts", {
      kind: "ssh-password",
      name: `acct-${randomUUID()}`,
      credentials: { kind: "ssh-password", username: "only" },
    });
    expect(badCreds.status).toBe(422);

    // Duplicate name -> 409.
    const dup = await adminReq(url, "POST", "/accounts", {
      kind: "ssh-password",
      name,
      credentials: sshPasswordCredentials("x"),
    });
    expect(dup.status).toBe(409);
  });

  test("list / get (schema hides secret) / update", async () => {
    const name = `acct-${randomUUID()}`;
    const created = await adminReq(url, "POST", "/accounts", {
      kind: "ssh-password",
      name,
      description: "before",
      credentials: sshPasswordCredentials("topsecret-value"),
      tags: ["a"],
    });
    const id = created.body.id as number;

    // List includes it.
    const list = await adminReq(url, "GET", "/accounts");
    expect(list.status).toBe(200);
    expect((list.body as Array<{ id: number }>).map((a) => a.id)).toContain(id);

    // Get returns a credentials schema that marks the password sensitive and
    // never leaks the actual secret value.
    const got = await adminReq(url, "GET", `/accounts/${id}`);
    expect(got.status).toBe(200);
    expect(got.body.name).toBe(name);
    expect(got.body.credentials_schema.kind).toBe("ssh-password");
    expect(got.body.credentials_schema.fields.password.sensitive).toBe(true);
    expect(JSON.stringify(got.body.credentials_schema)).not.toContain("topsecret-value");

    // Update description + tags.
    const updated = await adminReq(url, "PUT", `/accounts/${id}`, {
      description: "after",
      tags: ["b", "c"],
    });
    expect(updated.status).toBe(200);
    expect(updated.body.description).toBe("after");
    expect(updated.body.tags).toEqual(["b", "c"]);

    // Get of a non-existent account is 404.
    expect((await adminReq(url, "GET", `/accounts/999999`)).status).toBe(404);
  });

  test("reveal returns the stored secret to an admin", async () => {
    const created = await adminReq(url, "POST", "/accounts", {
      kind: "ssh-password",
      name: `acct-${randomUUID()}`,
      credentials: sshPasswordCredentials("reveal-me-please"),
    });
    const id = created.body.id as number;

    const login = await fetch(`${url}/api/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "123" }),
      tls: { rejectUnauthorized: false },
    });
    const cookie = login.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    const reveal = (accountId: number) => fetch(`${url}/admin/api/accounts/${accountId}/reveal`, {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ reason: "integration verification", password: "123" }),
      tls: { rejectUnauthorized: false },
    });
    const response = await reveal(id);
    expect(response.status).toBe(200);
    const revealed = await response.json() as any;
    expect(revealed.credentials.kind).toBe("ssh-password");
    expect(revealed.credentials.username).toBe("deploy");
    expect(revealed.credentials.password).toBe("reveal-me-please");
    expect((await reveal(999999)).status).toBe(404);
  });

  test("browser sessions need step-up to write accounts; blank secrets keep stored values", async () => {
    const login = await fetch(`${url}/api/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "123" }),
      tls: { rejectUnauthorized: false },
    } as any);
    const cookie = login.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    const sessionReq = async (method: string, path: string, body: unknown) => {
      const res = await fetch(`${url}/admin/api${path}`, {
        method, headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify(body),
        tls: { rejectUnauthorized: false },
      } as any);
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    const confirmation = { reason: "integration verification", password: "123" };
    const draft = { kind: "ssh-password", name: `acct-${randomUUID()}`, credentials: sshPasswordCredentials("keep-me") };

    expect((await sessionReq("POST", "/accounts", draft)).status).toBe(400);
    expect((await sessionReq("POST", "/accounts", { ...draft, confirmation: { ...confirmation, password: "wrong" } })).status).toBe(401);
    const created = await sessionReq("POST", "/accounts", { ...draft, rotation_due_at: "2030-01-01T00:00:00Z", confirmation });
    expect(created.status).toBe(201);
    expect(created.body.rotation_due_at).toStartWith("2030-01-01");
    const id = created.body.id as number;

    const detail = await adminReq(url, "GET", `/accounts/${id}`);
    expect(detail.body.credentials_public).toEqual({ kind: "ssh-password", username: "deploy" });

    const updated = await sessionReq("PUT", `/accounts/${id}`, {
      credentials: { kind: "ssh-password", username: "ops", password: "" },
      confirmation,
    });
    expect(updated.status).toBe(200);

    const reveal = await sessionReq("POST", `/accounts/${id}/reveal`, confirmation);
    expect(reveal.status).toBe(200);
    expect(reveal.body.credentials).toEqual({ kind: "ssh-password", username: "ops", password: "keep-me" });

    // Automation via admin token stays confirmation-free.
    expect((await adminReq(url, "PUT", `/accounts/${id}`, { description: "token edit" })).status).toBe(200);
  });

  test("a confirmation opens a sliding step-up window for the browser session", async () => {
    const login = async () => {
      const res = await fetch(`${url}/api/auth/login`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "123" }),
        tls: { rejectUnauthorized: false },
      } as any);
      return res.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    };
    const request = async (cookie: string, method: string, path: string, body?: unknown) => {
      const res = await fetch(`${url}${path}`, {
        method, headers: { "Content-Type": "application/json", Cookie: cookie },
        body: body === undefined ? undefined : JSON.stringify(body),
        tls: { rejectUnauthorized: false },
      } as any);
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    const cookie = await login();
    const draft = () => ({ kind: "ssh-password", name: `acct-${randomUUID()}`, credentials: sshPasswordCredentials("grace") });

    expect((await request(cookie, "GET", "/admin/api/accounts/step-up")).body).toEqual({ valid_until: null });
    expect((await request(cookie, "POST", "/admin/api/accounts", draft())).status).toBe(400);

    const created = await request(cookie, "POST", "/admin/api/accounts", { ...draft(), confirmation: { password: "123" } });
    expect(created.status).toBe(201);
    const opened = (await request(cookie, "GET", "/admin/api/accounts/step-up")).body.valid_until as string;
    expect(Date.parse(opened)).toBeGreaterThan(Date.now() + 14 * 60_000);

    // Inside the window: no confirmation needed, and each operation extends it.
    await Bun.sleep(1100);
    const id = created.body.id as number;
    expect((await request(cookie, "PUT", `/admin/api/accounts/${id}`, { description: "grace edit" })).status).toBe(200);
    expect((await request(cookie, "POST", `/admin/api/accounts/${id}/reveal`, {})).status).toBe(200);
    expect((await request(cookie, "POST", "/admin/api/accounts", draft())).status).toBe(201);
    const extended = (await request(cookie, "GET", "/admin/api/accounts/step-up")).body.valid_until as string;
    expect(Date.parse(extended)).toBeGreaterThan(Date.parse(opened));

    // A supplied factor is still verified inside the window.
    expect((await request(cookie, "PUT", `/admin/api/accounts/${id}`, { description: "x", confirmation: { password: "wrong" } })).status).toBe(401);

    // Grace use is audited.
    const audit = await adminReq(url, "POST", "/management-audit", { limit: 100 });
    const rows = audit.body as { values: { confirmation?: string } }[];
    expect(rows.some(row => row.values.confirmation === "grace")).toBe(true);

    // Another session and a logged-out session need a fresh confirmation.
    const other = await login();
    expect((await request(other, "PUT", `/admin/api/accounts/${id}`, { description: "y" })).status).toBe(400);
    await request(cookie, "POST", "/api/auth/logout");
    const again = await login();
    expect((await request(again, "POST", `/admin/api/accounts/${id}/reveal`, {})).status).toBe(400);
  });

  test("a clone takes the secrets it leaves blank from its source", async () => {
    const source = await adminReq(url, "POST", "/accounts", {
      kind: "ssh-key",
      name: `key-${randomUUID()}`,
      credentials: { kind: "ssh-key", username: "root", private_key_pem: "", generate: "ed25519" },
    });
    expect(source.status).toBe(201);
    const clone = await adminReq(url, "POST", "/accounts", {
      kind: "ssh-key",
      name: `key-${randomUUID()}`,
      clone_from: source.body.id,
      credentials: { kind: "ssh-key", username: "deploy", private_key_pem: "" },
    });
    expect(clone.status).toBe(201);
    expect(clone.body.id).not.toBe(source.body.id);

    // An administrator of its own: confirmations are throttled per user,
    // and the other tests confirm as "admin".
    const operator = await adminReq(url, "POST", "/users", { username: `admin-${randomUUID()}` });
    await adminReq(url, "POST", `/users/${operator.body.id}/credentials/passwords`, { password: "123" });
    const roles = await adminReq(url, "GET", "/roles?search=admin");
    const adminRole = (roles.body.items ?? roles.body).find((role: { name: string }) => role.name === "admin");
    await adminReq(url, "POST", `/users/${operator.body.id}/roles/${adminRole.id}`, {});
    const login = await fetch(`${url}/api/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: operator.body.username, password: "123" }),
      tls: { rejectUnauthorized: false },
    });
    expect(login.status).toBe(201);
    const cookie = login.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    // The first reveal confirms with the password; the rest fall into the
    // step-up window it opens, which keeps them out of the reveal throttle.
    const reveal = async (accountId: number, password?: string) => (await (await fetch(`${url}/admin/api/accounts/${accountId}/reveal`, {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ reason: "integration verification", password }),
      tls: { rejectUnauthorized: false },
    })).json() as any).credentials;
    const original = await reveal(source.body.id, "123");
    const copied = await reveal(clone.body.id);
    expect(original.private_key_pem).toContain("PRIVATE KEY");
    expect(copied.private_key_pem).toBe(original.private_key_pem);
    expect(copied.username).toBe("deploy");
    expect(original.username).toBe("root");

    // A secret that is given replaces the copied one.
    const password = await adminReq(url, "POST", "/accounts", {
      kind: "ssh-password", name: `acct-${randomUUID()}`, credentials: sshPasswordCredentials("first"),
    });
    const keep = await adminReq(url, "POST", "/accounts", {
      kind: "ssh-password", name: `acct-${randomUUID()}`, clone_from: password.body.id,
      credentials: { kind: "ssh-password", username: "other", password: "" },
    });
    const replace = await adminReq(url, "POST", "/accounts", {
      kind: "ssh-password", name: `acct-${randomUUID()}`, clone_from: password.body.id,
      credentials: sshPasswordCredentials("second"),
    });
    expect((await reveal(keep.body.id)).password).toBe("first");
    expect((await reveal(replace.body.id)).password).toBe("second");

    // A browser session confirms every clone: the step-up window the
    // reveals above opened covers a plain create, not copying a secret.
    const browserCreate = async (body: unknown) => fetch(`${url}/admin/api/accounts`, {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(body),
      tls: { rejectUnauthorized: false },
    });
    const cloneBody = () => ({
      kind: "ssh-key", name: `key-${randomUUID()}`, clone_from: source.body.id,
      credentials: { kind: "ssh-key", username: "ops", private_key_pem: "" },
    });
    const plain = await browserCreate({
      kind: "ssh-password", name: `acct-${randomUUID()}`, credentials: sshPasswordCredentials("in-window"),
    });
    expect(plain.status).toBe(201);
    const unconfirmed = await browserCreate(cloneBody());
    expect(unconfirmed.status).toBe(400);
    expect(await unconfirmed.json()).toBe("confirmation is required");
    expect((await browserCreate({ ...cloneBody(), confirmation: { password: "wrong" } })).status).toBe(401);
    expect((await browserCreate({ ...cloneBody(), confirmation: { password: "123" } })).status).toBe(201);

    // Another kind or a missing source is refused; so is a blank secret without a source.
    const otherKind = await adminReq(url, "POST", "/accounts", {
      kind: "ssh-password", name: `acct-${randomUUID()}`, clone_from: source.body.id,
      credentials: { kind: "ssh-password", username: "deploy", password: "" },
    });
    expect(otherKind.status).toBe(422);
    const missing = await adminReq(url, "POST", "/accounts", {
      kind: "ssh-key", name: `key-${randomUUID()}`, clone_from: 999999,
      credentials: { kind: "ssh-key", username: "deploy", private_key_pem: "" },
    });
    expect(missing.status).toBe(422);
    const blank = await adminReq(url, "POST", "/accounts", {
      kind: "ssh-key", name: `key-${randomUUID()}`,
      credentials: { kind: "ssh-key", username: "deploy", private_key_pem: "" },
    });
    expect(blank.status).toBe(422);
  });

  test("references list referencing targets and block deletion while referenced", async () => {
    const account = await adminReq(url, "POST", "/accounts", {
      kind: "ssh-password",
      name: `acct-${randomUUID()}`,
      credentials: sshPasswordCredentials("bound"),
    });
    const accountId = account.body.id as number;

    // No references yet.
    const before = await adminReq(url, "GET", `/accounts/${accountId}/references`);
    expect(before.status).toBe(200);
    expect(before.body).toEqual([]);

    // Bind the account to a new SSH target as its primary credential.
    const targetName = `ssh-${randomUUID()}`;
    const target = await adminReq(url, "POST", "/targets", {
      name: targetName,
      options: {
        kind: "Ssh",
        host: "localhost",
        port: 22,
        username: "root",
        auth: { kind: "PublicKey" },
      },
      accounts: [{ account_id: accountId, role: "primary" }],
    });
    expect(target.status).toBe(201);
    const targetId = target.body.id as string;

    // References now list the binding.
    const refs = await adminReq(url, "GET", `/accounts/${accountId}/references`);
    expect(refs.status).toBe(200);
    expect(refs.body.length).toBe(1);
    expect(refs.body[0].target_id).toBe(targetId);
    expect(refs.body[0].target_name).toBe(targetName);
    expect(refs.body[0].target_kind).toBe("ssh");
    expect(refs.body[0].role).toBe("primary");

    // The summary reference_count reflects the binding.
    const got = await adminReq(url, "GET", `/accounts/${accountId}`);
    expect(got.body.reference_count).toBe(1);

    const summaries = await adminReq(url, "GET", `/accounts?q=${account.body.name}`);
    expect(summaries.body).toMatchObject([{ id: accountId, reference_count: 1 }]);
    expect(summaries.body[0]).not.toHaveProperty("credentials");
    const targets = await adminReq(url, "GET", `/targets?search=${targetName}`);
    expect(targets.body).toMatchObject([{ id: targetId, accounts: [
      { account_id: accountId, role: "primary", account_name: account.body.name },
    ] }]);

    // Deletion is blocked with a 409 that surfaces the references.
    const blocked = await adminReq(url, "DELETE", `/accounts/${accountId}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe("account_in_use");
    expect(blocked.body.reference_count).toBe(1);
    expect(blocked.body.references.length).toBe(1);
    expect(blocked.body.references[0].target_id).toBe(targetId);

    // Remove the reference by deleting the target, then deletion succeeds.
    expect((await adminReq(url, "DELETE", `/targets/${targetId}`)).status).toBe(204);
    const afterRefs = await adminReq(url, "GET", `/accounts/${accountId}/references`);
    expect(afterRefs.body).toEqual([]);

    expect((await adminReq(url, "DELETE", `/accounts/${accountId}`)).status).toBe(204);
    expect((await adminReq(url, "GET", `/accounts/${accountId}`)).status).toBe(404);

    // Deleting an already-deleted account is 404.
    expect((await adminReq(url, "DELETE", `/accounts/${accountId}`)).status).toBe(404);
  });
});
