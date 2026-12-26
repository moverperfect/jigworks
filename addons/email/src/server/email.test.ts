import { afterEach, describe, expect, it, vi } from "vitest";
import { sendEmail, sender } from "./email";

const env = { RESEND_API_KEY: "re_test_key" };
const email = { to: "owner@example.com", subject: "Ada signed up", text: "Ada is coming on Sunday." };

/** Replaces `fetch` with one that answers each call with a copy of `response`, as Resend would: a body can be read only once. */
const resendAnswers = (response: Response) => vi.spyOn(globalThis, "fetch").mockImplementation(async () => response.clone());

describe("sending an email", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends it to Resend with the key, from the test sender, and gives back its ID", async () => {
    const resend = resendAnswers(Response.json({ id: "email-1" }));
    expect(await sendEmail(env, { ...email, html: "<p>Ada is coming on Sunday.</p>", replyTo: "ada@example.com" })).toEqual({
      ok: true,
      id: "email-1",
    });

    expect(resend).toHaveBeenCalledOnce();
    const [url, init] = resend.mock.calls[0]!;
    expect(url).toBe("https://api.resend.com/emails");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({ Authorization: "Bearer re_test_key", "Content-Type": "application/json" });
    expect(JSON.parse(init?.body as string)).toEqual({
      from: "onboarding@resend.dev",
      to: "owner@example.com",
      subject: "Ada signed up",
      text: "Ada is coming on Sunday.",
      html: "<p>Ada is coming on Sunday.</p>",
      reply_to: "ada@example.com",
    });
  });

  it("sends two emails in one test, each read from what was sent", async () => {
    const resend = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ id: "email-1" }));
    expect(await sendEmail(env, email)).toEqual({ ok: true, id: "email-1" });
    expect(await sendEmail(env, { ...email, to: "ada@example.com", subject: "You're signed up" })).toEqual({ ok: true, id: "email-1" });
    const sent = resend.mock.calls.map(([, init]) => JSON.parse(init?.body as string));
    expect(sent.map(({ to, subject }) => [to, subject])).toEqual([
      ["owner@example.com", "Ada signed up"],
      ["ada@example.com", "You're signed up"],
    ]);
  });

  it("sends from another address, to several", async () => {
    const resend = resendAnswers(Response.json({ id: "email-2" }));
    await sendEmail(env, { ...email, to: ["a@example.com", "b@example.com"], from: "Sunday Runs <runs@example.com>" });
    expect(JSON.parse(resend.mock.calls[0]![1]?.body as string)).toMatchObject({
      from: "Sunday Runs <runs@example.com>",
      to: ["a@example.com", "b@example.com"],
    });
  });

  it("reports an email Resend refuses, in Resend's words", async () => {
    const refusal =
      "You can only send testing emails to your own email address (owner@example.com). To send emails to other recipients, please verify a domain at resend.com/domains, and change the `from` address to an email using this domain.";
    resendAnswers(Response.json({ statusCode: 403, name: "validation_error", message: refusal }, { status: 403 }));
    expect(await sendEmail(env, { ...email, to: "someone@example.com" })).toEqual({ ok: false, error: `Resend refused the email: ${refusal}` });
  });

  it("reports Resend failing without saying why, and Resend out of reach, without throwing", async () => {
    resendAnswers(new Response("Bad gateway", { status: 502, statusText: "Bad Gateway" }));
    expect(await sendEmail(env, email)).toEqual({ ok: false, error: "The email wasn't sent: Resend answered 502 Bad Gateway" });

    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network connection lost."));
    expect(await sendEmail(env, email)).toEqual({
      ok: false,
      error: "The email wasn't sent: Resend couldn't be reached (Network connection lost.).",
    });
  });

  it("reports Resend busy or failing for a moment as not sent, even with a message, so it can be tried again", async () => {
    resendAnswers(Response.json({ statusCode: 429, name: "rate_limit_exceeded", message: "Too many requests." }, { status: 429, statusText: "Too Many Requests" }));
    expect(await sendEmail(env, email)).toEqual({ ok: false, error: "The email wasn't sent: Resend answered 429 Too Many Requests: Too many requests." });
    resendAnswers(Response.json({ statusCode: 500, name: "application_error", message: "Something went wrong." }, { status: 500 }));
    expect(await sendEmail(env, email)).toEqual({ ok: false, error: "The email wasn't sent: Resend answered 500 Internal Server Error: Something went wrong." });
  });

  it("sends an email's idempotency key, so Resend takes it once however often it's sent", async () => {
    const resend = resendAnswers(Response.json({ id: "email-1" }));
    await sendEmail(env, { ...email, idempotencyKey: "signup-1" });
    const init = resend.mock.calls[0]![1];
    expect(init?.headers).toMatchObject({ "Idempotency-Key": "signup-1" });
    expect(JSON.parse(init?.body as string)).toEqual({ from: sender, ...email });
  });

  it("tells a key Resend is still working on, which can be tried again, from one it took with other words", async () => {
    const conflict = (name: string, message: string) => resendAnswers(Response.json({ statusCode: 409, name, message }, { status: 409, statusText: "Conflict" }));
    conflict("concurrent_idempotent_requests", "There is another request in progress.");
    expect(await sendEmail(env, { ...email, idempotencyKey: "signup-1" })).toEqual({
      ok: false,
      error: "The email wasn't sent: Resend answered 409 Conflict: There is another request in progress.",
    });
    conflict("invalid_idempotent_request", "The request body was modified.");
    expect(await sendEmail(env, { ...email, idempotencyKey: "signup-1" })).toEqual({
      ok: false,
      error: "Resend already took an email with this idempotency key and other words, so this one wasn't sent.",
    });
  });

  it("counts an email Resend took as sent, even when the rest of its answer is lost", async () => {
    resendAnswers(new Response('{"id":"ema'));
    expect(await sendEmail(env, email)).toEqual({ ok: true, id: "" });
  });

  it("stops waiting for Resend after 10 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new Error("Timed out")));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      init?.signal?.throwIfAborted();
      return Response.json({ id: "late" });
    });
    expect(await sendEmail(env, email)).toEqual({ ok: false, error: "The email wasn't sent: Resend couldn't be reached (Timed out)." });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000);
  });

  it("sends nothing before the key is set", async () => {
    const resend = resendAnswers(Response.json({ id: "never" }));
    expect(await sendEmail({}, email)).toEqual({ ok: false, error: "The email wasn't sent: the Secret RESEND_API_KEY hasn't been set yet." });
    expect(resend).not.toHaveBeenCalled();
  });
});
