import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("PostgreSQL persists accounts, sessions, tasks, and grades", {
  skip: process.env.TEST_POSTGRES !== "1",
}, async (t) => {
  assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required for the PostgreSQL integration test");
  const schema = `ab_test_${randomBytes(8).toString("hex")}`;
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10_000 });
  const messages = [];
  const smtp = new SMTPServer({
    authOptional: true,
    disabledCommands: ["STARTTLS"],
    onData(stream, _session, callback) {
      let raw = "";
      stream.on("data", (chunk) => { raw += chunk.toString(); });
      stream.on("end", () => { messages.push(raw); callback(null, "Accepted"); });
    },
  });
  await new Promise((resolve) => smtp.listen(0, "127.0.0.1", resolve));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const vercelBundle = process.env.TEST_VERCEL_BUNDLE === "1";
  let child;
  let serverOutput = "";
  async function stop() {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
    }
  }
  t.after(async () => {
    await stop();
    await new Promise((resolve) => smtp.close(resolve));
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  });
  async function start() {
    child = spawn(process.execPath, [
      vercelBundle ? ".vercel/output/functions/index.func/server.mjs" : "server.js",
    ], {
      env: {
        ...process.env,
        NODE_ENV: vercelBundle ? "production" : "test",
        VERCEL: vercelBundle ? "1" : "",
        DATABASE_SCHEMA: schema,
        PORT: String(port),
        BASE_URL: vercelBundle ? "https://academicbuddy.example.test" : baseUrl,
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(smtp.server.address().port),
        SMTP_SECURE: "false",
        SMTP_USER: "",
        SMTP_PASS: "",
        EMAIL_FROM: "AcademicBuddy test <noreply@example.test>",
        AI_PROVIDER: "openai-compatible",
        AI_MODEL: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serverOutput = "";
    child.stderr.on("data", (chunk) => { serverOutput += chunk; });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Server did not start: ${serverOutput}`)), 60_000);
      child.stdout.on("data", (chunk) => {
        if (chunk.toString().includes("AcademicBuddy listening")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited ${code}: ${serverOutput}`));
      });
    });
  }
  async function request(route, body, cookie) {
    let response;
    try {
      response = await fetch(`${baseUrl}${route}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(cookie ? { Cookie: cookie } : {}),
        },
        signal: AbortSignal.timeout(30_000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new Error(`Request ${route} failed: ${error.message}\n${serverOutput}`, { cause: error });
    }
    return {
      response,
      body: await response.json(),
      cookie: response.headers.get("set-cookie")?.split(";")[0],
    };
  }

  await start();
  const credentials = { fullName: "Test Student", email: "student@example.test", password: "A-good-password-123" };
  const signups = await Promise.all([
    request("/api/auth/signup", credentials),
    request("/api/auth/signup", { ...credentials, email: "STUDENT@example.test" }),
  ]);
  assert.deepEqual(signups.map((result) => result.response.status).sort(), [201, 409]);
  const decoded = messages[0].replace(/=\r?\n/g, "").replace(/=3D/gi, "=");
  const token = decoded.match(/[?&]verify=([A-Za-z0-9_-]+)/)?.[1];
  assert.ok(token);
  const verifications = await Promise.all([
    request("/api/auth/verify", { token }),
    request("/api/auth/verify", { token }),
  ]);
  assert.deepEqual(verifications.map((result) => result.response.status).sort(), [200, 400]);
  assert.equal((await request("/api/auth/verify", { token })).response.status, 400);
  const login = await request("/api/auth/login", credentials);
  assert.equal(login.response.status, 200);
  assert.equal(login.body.user.name, credentials.fullName);
  assert.ok(login.cookie);
  const task = await request("/api/tasks", { title: "Test task", subject: "Biology" }, login.cookie);
  assert.equal(task.response.status, 201);
  const grade = await request("/api/grades", {
    subject: "Biology", assessment: "Quiz", score: 7, maxScore: 8,
  }, login.cookie);
  assert.equal(grade.response.status, 201);
  const updatedSubject = await request("/api/grade-subjects", {
    subject: "BIOLOGY", maxScore: 100,
  }, login.cookie);
  assert.equal(updatedSubject.response.status, 200);
  assert.equal(updatedSubject.body.subject.maxScore, 100);
  assert.equal((await request("/api/grade-subjects", undefined, login.cookie)).body.subjects.length, 1);
  await stop();
  await start();
  assert.equal((await request("/api/me", undefined, login.cookie)).response.status, 200);
  assert.equal((await request("/api/tasks", undefined, login.cookie)).body.tasks[0].title, "Test task");
  const persistedGrade = (await request("/api/grades", undefined, login.cookie)).body.grades[0];
  assert.equal(persistedGrade.score, 7);
  assert.equal(persistedGrade.maxScore, 8);
  assert.equal((await request("/api/auth/forgot-password", { email: credentials.email })).response.status, 200);
  const resetMessage = messages.at(-1).replace(/=\r?\n/g, "").replace(/=3D/gi, "=");
  const resetToken = resetMessage.match(/[?&]reset=([A-Za-z0-9_-]+)/)?.[1];
  assert.ok(resetToken);
  const resets = await Promise.all([
    request("/api/auth/reset-password", { token: resetToken, password: "Another-good-password-123" }),
    request("/api/auth/reset-password", { token: resetToken, password: "Another-good-password-123" }),
  ]);
  assert.deepEqual(resets.map((result) => result.response.status).sort(), [200, 400]);
  assert.equal((await request("/api/me", undefined, login.cookie)).response.status, 401);
  const newLogin = await request("/api/auth/login", { ...credentials, password: "Another-good-password-123" });
  assert.equal(newLogin.response.status, 200);
  assert.equal((await request("/api/auth/logout", {}, newLogin.cookie)).response.status, 200);
  assert.equal((await request("/api/me", undefined, newLogin.cookie)).response.status, 401);
});
