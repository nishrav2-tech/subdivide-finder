// Supabase Edge Function: sf-gmail
// Sends Subdivide Finder emails through Gmail, server side, with Jay's permission rules.
//
// Who can do what (table sf_members):
//   role "owner"            : Jay. Connects the main sending Gmail, sends, and sets everyone else's permissions.
//   can_send = true         : may press Send now. The email goes out from the owner's connected Gmail.
//   can_use_own_gmail = true: may also connect their own Gmail and choose it as the sender.
// Everyone else is read-only for email. Nothing is on by default.
//
// Secrets to set in Supabase (Edge Functions > Secrets):
//   GOOGLE_CLIENT_ID      Google Cloud OAuth client (type "Web application")
//   GOOGLE_CLIENT_SECRET  that client's secret
//   SF_SITE_URL           optional, defaults to https://nishrav2-tech.github.io/subdivide-finder/
// The Google client needs this Authorized redirect URI:
//   https://<project-ref>.supabase.co/functions/v1/sf-gmail
//
// Refresh tokens are stored in sf_gmail_accounts (RLS on, no policies: only this function can read them).
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2";

const SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.metadata", // headers only, to thread replies correctly
].join(" ");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SITE = (Deno.env.get("SF_SITE_URL") || "https://nishrav2-tech.github.io/subdivide-finder/").replace(/\/?$/, "/");
const REDIRECT = SUPABASE_URL + "/functions/v1/sf-gmail";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

type Member = { email: string; role: string; can_send: boolean; can_use_own_gmail: boolean };
type Account = { email: string; kind: string; member_email: string; refresh_token: string; display_name: string | null; connected_at: string };
class Fail extends Error { constructor(public status: number, msg: string, public code = "error") { super(msg); } }

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
function admin(): SupabaseClient {
  return createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
}
function googleCfg() {
  const id = Deno.env.get("GOOGLE_CLIENT_ID"), secret = Deno.env.get("GOOGLE_CLIENT_SECRET");
  if (!id || !secret) throw new Fail(503, "Gmail isn't set up yet: add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to the sf-gmail function's secrets.", "not_configured");
  return { id, secret };
}
async function whoAmI(req: Request, db: SupabaseClient): Promise<Member> {
  const auth = req.headers.get("Authorization") ?? "";
  const userClient = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
  const { data } = await userClient.auth.getUser();
  const email = data?.user?.email?.toLowerCase();
  if (!email) throw new Fail(401, "Sign in first.", "signin");
  const { data: m } = await db.from("sf_members").select("email,role,can_send,can_use_own_gmail").eq("email", email).maybeSingle();
  if (!m) throw new Fail(403, "This account is not on the Subdivide Finder team.", "not_member");
  return m as Member;
}
const isOwner = (m: Member) => m.role === "owner";
const canSend = (m: Member) => isOwner(m) || !!m.can_send;

async function accounts(db: SupabaseClient) {
  const { data, error } = await db.from("sf_gmail_accounts").select("*");
  if (error) throw new Fail(500, error.message);
  return (data || []) as Account[];
}
const pub = (a?: Account | null) => a ? { email: a.email, name: a.display_name, connectedAt: a.connected_at, member: a.member_email } : null;

async function accessToken(db: SupabaseClient, a: Account) {
  const g = googleCfg();
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: g.id, client_secret: g.secret, refresh_token: a.refresh_token, grant_type: "refresh_token" }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    if (j.error === "invalid_grant") throw new Fail(409, `Gmail access for ${a.email} has expired or was removed. Reconnect it on the Email access tab.`, "reconnect");
    throw new Fail(502, "Google sign-in failed: " + (j.error_description || j.error || r.status));
  }
  return j.access_token as string;
}
async function gmail(token: string, path: string, init: RequestInit = {}) {
  const r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/" + path, { ...init, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Fail(502, "Gmail error " + r.status + ": " + (j?.error?.message || ""), "gmail");
  return j;
}

// ---------- MIME ----------
function b64url(s: string) {
  const bytes = new TextEncoder().encode(s);
  let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function encHeader(s: string) { return /^[\x20-\x7e]*$/.test(s) ? s : "=?UTF-8?B?" + btoa(String.fromCharCode(...new TextEncoder().encode(s))) + "?="; }
function cleanAddrs(a: unknown): string[] {
  return (Array.isArray(a) ? a : []).map((x) => String(x || "").trim()).filter((x) => /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(x));
}
function esc(s: string) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function buildRaw(o: { from: string; fromName?: string | null; to: string[]; cc: string[]; subject: string; body: string; inReplyTo?: string; references?: string }) {
  const boundary = "sf_" + crypto.randomUUID().replace(/-/g, "");
  const from = o.fromName ? `${encHeader(o.fromName.replace(/["\r\n]/g, ""))} <${o.from}>` : o.from;
  const html = '<div style="font-family:Arial,sans-serif;font-size:14px">' + esc(o.body).replace(/\r?\n/g, "<br>") + "</div>";
  const lines = [
    "From: " + from,
    "To: " + o.to.join(", "),
    o.cc.length ? "Cc: " + o.cc.join(", ") : null,
    "Subject: " + encHeader(o.subject.replace(/[\r\n]+/g, " ")),
    o.inReplyTo ? "In-Reply-To: " + o.inReplyTo : null,
    o.inReplyTo ? "References: " + ((o.references ? o.references + " " : "") + o.inReplyTo) : null,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    "--" + boundary, 'Content-Type: text/plain; charset="UTF-8"', "", o.body,
    "--" + boundary, 'Content-Type: text/html; charset="UTF-8"', "", html,
    "--" + boundary + "--",
  ].filter((x) => x !== null).join("\r\n");
  return b64url(lines);
}
function addBusinessDays(d: Date, n: number) {
  const x = new Date(d); let k = 0;
  while (k < n) { x.setUTCDate(x.getUTCDate() + 1); const w = x.getUTCDay(); if (w !== 0 && w !== 6) k++; }
  return x;
}

// ---------- actions ----------
async function getStatus(db: SupabaseClient, me: Member) {
  const all = await accounts(db);
  let configured = true; try { googleCfg(); } catch (_) { configured = false; }
  return {
    me: me.email, role: me.role, canSend: canSend(me), canUseOwn: !isOwner(me) && !!me.can_use_own_gmail, configured,
    owner: pub(all.find((a) => a.kind === "owner")),
    own: pub(all.find((a) => a.kind === "own" && a.member_email === me.email)),
    others: isOwner(me) ? all.filter((a) => a.kind === "own").map(pub) : undefined,
  };
}

async function connect(db: SupabaseClient, me: Member, body: { kind?: string }) {
  const kind = body.kind === "own" ? "own" : "owner";
  if (kind === "owner" && !isOwner(me)) throw new Fail(403, "Only Jay can connect the main sending Gmail.", "forbidden");
  if (kind === "own" && (isOwner(me) || !me.can_use_own_gmail)) throw new Fail(403, "Jay hasn't allowed you to use your own Gmail.", "forbidden");
  const g = googleCfg();
  const state = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
  await db.from("sf_gmail_oauth").delete().lt("created_at", new Date(Date.now() - 3600e3).toISOString());
  const { error } = await db.from("sf_gmail_oauth").insert({ state, member_email: me.email, kind });
  if (error) throw new Fail(500, error.message);
  const p = new URLSearchParams({
    client_id: g.id, redirect_uri: REDIRECT, response_type: "code", scope: SCOPES,
    access_type: "offline", prompt: "consent select_account", include_granted_scopes: "true", state,
  });
  p.set("login_hint", me.email);
  return { url: "https://accounts.google.com/o/oauth2/v2/auth?" + p.toString() };
}

function back(params: Record<string, string>) {
  const url = SITE + "?" + new URLSearchParams(params).toString() + "#/email";
  return new Response(null, { status: 302, headers: { Location: url } });
}
async function callback(db: SupabaseClient, u: URL) {
  const state = u.searchParams.get("state") || "", code = u.searchParams.get("code") || "";
  if (u.searchParams.get("error")) return back({ gmail: "error", msg: "Google sign-in was cancelled." });
  if (!state || !code) return back({ gmail: "error", msg: "Missing sign-in details." });
  const { data: st } = await db.from("sf_gmail_oauth").delete().eq("state", state).select().maybeSingle();
  if (!st || Date.now() - Date.parse(st.created_at) > 15 * 60e3) return back({ gmail: "error", msg: "That sign-in link expired. Try Connect again." });
  // Re-check permission at the moment of connecting.
  const { data: m } = await db.from("sf_members").select("email,role,can_send,can_use_own_gmail").eq("email", st.member_email).maybeSingle();
  if (!m || (st.kind === "owner" && m.role !== "owner") || (st.kind === "own" && !m.can_use_own_gmail)) return back({ gmail: "error", msg: "You no longer have permission to connect Gmail." });
  const g = googleCfg();
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: g.id, client_secret: g.secret, redirect_uri: REDIRECT, grant_type: "authorization_code" }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.id_token) return back({ gmail: "error", msg: "Google didn't accept the sign-in (" + (j.error_description || j.error || r.status) + ")." });
  const granted = String(j.scope || "");
  if (!/gmail\.send/.test(granted)) return back({ gmail: "error", msg: "Tick the box that lets Subdivide Finder send email, then try again." });
  if (!j.refresh_token) return back({ gmail: "error", msg: "Google didn't return a lasting sign-in. Remove Subdivide Finder at myaccount.google.com/permissions and connect again." });
  // id_token came straight from Google's token endpoint over TLS, so its claims can be read without re-verifying.
  const claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(j.id_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))));
  const email = String(claims.email || "").toLowerCase();
  if (!email || claims.email_verified === false) return back({ gmail: "error", msg: "Couldn't read the Gmail address." });
  const all = await accounts(db);
  const clash = all.find((a) => a.email === email && (a.kind !== st.kind || a.member_email !== st.member_email));
  if (clash) return back({ gmail: "error", msg: email + " is already connected by someone else." });
  if (st.kind === "owner") await db.from("sf_gmail_accounts").delete().eq("kind", "owner");
  else await db.from("sf_gmail_accounts").delete().eq("kind", "own").eq("member_email", st.member_email);
  const { error } = await db.from("sf_gmail_accounts").upsert({
    email, kind: st.kind, member_email: st.member_email, refresh_token: j.refresh_token, scopes: granted,
    display_name: claims.name || null, connected_at: new Date().toISOString(),
  });
  if (error) return back({ gmail: "error", msg: "Couldn't save the connection." });
  return back({ gmail: "connected", account: email });
}

async function disconnect(db: SupabaseClient, me: Member, body: { kind?: string; member?: string }) {
  const all = await accounts(db);
  let a: Account | undefined;
  if (body.kind === "owner") { if (!isOwner(me)) throw new Fail(403, "Only Jay can disconnect the main Gmail.", "forbidden"); a = all.find((x) => x.kind === "owner"); }
  else {
    const who = isOwner(me) && body.member ? String(body.member).toLowerCase() : me.email; // Jay can remove anyone's own Gmail
    a = all.find((x) => x.kind === "own" && x.member_email === who);
  }
  if (!a) return { ok: true };
  try { await fetch("https://oauth2.googleapis.com/revoke?token=" + encodeURIComponent(a.refresh_token), { method: "POST" }); } catch (_) { /* still remove */ }
  await db.from("sf_gmail_accounts").delete().eq("email", a.email);
  return { ok: true };
}

async function send(db: SupabaseClient, me: Member, body: { ideaId?: string; from?: string; body?: string }) {
  if (!canSend(me)) throw new Fail(403, "Jay hasn't given you permission to send email from Subdivide Finder.", "forbidden");
  const ideaId = String(body.ideaId || "");
  if (!ideaId) throw new Fail(400, "Missing email id.");
  const all = await accounts(db);
  const useOwn = body.from === "own";
  if (useOwn && (isOwner(me) || !me.can_use_own_gmail)) throw new Fail(403, "Jay hasn't allowed you to send from your own Gmail.", "forbidden");
  const acct = useOwn ? all.find((a) => a.kind === "own" && a.member_email === me.email) : all.find((a) => a.kind === "owner");
  if (!acct) throw new Fail(409, useOwn ? "Connect your Gmail on the Email access tab first." : "Jay's Gmail isn't connected yet (Email access tab).", "no_account");

  // Claim the email so two clicks (or Claude's check) can't send it twice.
  const { data: rows, error: claimErr } = await db.rpc("sf_claim_idea", { p_id: ideaId, p_by: me.email });
  if (claimErr) throw new Fail(500, claimErr.message);
  const idea = rows && rows[0] && rows[0].doc;
  if (!idea) throw new Fail(409, "This email was already sent, or it isn't drafted yet.", "state");
  const release = async (msg: string) => {
    await db.rpc("sf_release_idea", { p_id: ideaId, p_state: idea.prevState === "approved" ? "approved" : "draft", p_error: msg });
  };
  let sentOk = false;
  try {
    if (idea.offer) throw new Fail(400, "Offer emails go through your real estate agent now, not from here.", "offer");
    const dr = idea.draft || {};
    const to = cleanAddrs(dr.to), cc = cleanAddrs(dr.cc);
    if (!to.length) throw new Fail(400, "This draft has no valid To address. Add the agent's email first.", "no_to");
    const text = typeof body.body === "string" && body.body.trim() ? body.body : String(dr.body || "");
    if (!text.trim()) throw new Fail(400, "The email is empty.");
    let subject = String(dr.subject || "").trim();

    // Replies go out in the existing thread, from the Gmail that holds it.
    let threadId: string | undefined, inReplyTo: string | undefined, references: string | undefined;
    let outreach: Record<string, unknown> | null = null;
    if (idea.kind === "reply" && idea.threadId) {
      const { data: o } = await db.from("sf_outreach").select("doc").eq("id", idea.threadId).maybeSingle();
      outreach = (o?.doc as Record<string, unknown>) || null;
      const holder = String((outreach && outreach.account) || all.find((a) => a.kind === "owner")?.email || "");
      if (holder && holder !== acct.email) throw new Fail(409, `This conversation is in ${holder}'s Gmail, so the reply has to go from that account.`, "wrong_account");
      threadId = idea.threadId;
    }
    const token = await accessToken(db, acct);
    if (threadId) {
      const th = await gmail(token, `threads/${threadId}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References&metadataHeaders=Subject`);
      const msgs = (th.messages || []) as { payload?: { headers?: { name: string; value: string }[] } }[];
      const last = msgs[msgs.length - 1];
      const hv = (n: string) => (last?.payload?.headers || []).find((x) => x.name.toLowerCase() === n.toLowerCase())?.value;
      inReplyTo = hv("Message-ID"); references = hv("References");
      const firstSubj = (msgs[0]?.payload?.headers || []).find((x) => x.name.toLowerCase() === "subject")?.value || subject;
      if (!subject) subject = /^re:/i.test(firstSubj) ? firstSubj : "Re: " + firstSubj;
    }
    if (!subject) throw new Fail(400, "The draft has no subject.");
    const raw = buildRaw({ from: acct.email, fromName: acct.display_name, to, cc, subject, body: text, inReplyTo, references });
    const sent = await gmail(token, "messages/send", { method: "POST", body: JSON.stringify(threadId ? { raw, threadId } : { raw }) });
    sentOk = true;
    const now = new Date();
    const nowIso = now.toISOString();

    // Record it the same way Claude's checks do.
    const { data: settings } = await db.from("sf_settings").select("doc").eq("id", "criteria").maybeSingle();
    const fuDays = +((settings?.doc as { outreach?: { followUpDays?: number } })?.outreach?.followUpDays || 3);
    const followUpDue = addBusinessDays(now, fuDays).toISOString();
    const viewUrl = `https://mail.google.com/mail/?authuser=${encodeURIComponent(acct.email)}#all/${sent.threadId}`;
    const msg = { id: sent.id, dir: "out", from: acct.email, fromName: acct.display_name || acct.email, date: nowIso, body: text, viewUrl, sentBy: me.email };
    const newIdea = { ...idea, state: "sent", sentAt: nowIso, sentMessageId: sent.id, sentThreadId: sent.threadId, sentBy: me.email, sentFrom: acct.email,
      followUpDue, draft: { ...dr, body: text, subject }, sendError: null, sendingBy: null, sendingAt: null, prevState: null };
    await db.from("sf_ideas").update({ doc: newIdea }).eq("id", ideaId);

    const { data: ex } = await db.from("sf_outreach").select("doc").eq("id", sent.threadId).maybeSingle();
    if (ex) {
      const d = ex.doc as Record<string, unknown>;
      const msgs = Array.isArray(d.messages) ? (d.messages as { id: string }[]) : [];
      if (!msgs.some((m) => m.id === sent.id)) msgs.push(msg);
      await db.from("sf_outreach").update({ doc: { ...d, messages: msgs, followUpDue, lastOutboundAt: nowIso } }).eq("id", sent.threadId);
    } else {
      let deal: Record<string, unknown> = {};
      if (idea.dealId) { const { data: dd } = await db.from("sf_deals").select("doc").eq("id", idea.dealId).maybeSingle(); deal = (dd?.doc as Record<string, unknown>) || {}; }
      const ag = (deal.agent || {}) as Record<string, string>;
      await db.from("sf_outreach").insert({ id: sent.threadId, doc: {
        dealId: idea.dealId || null, runId: deal.runId || idea.runId || null, search: deal.runId || idea.runId || null, county: deal.county || null,
        property: deal.address || idea.property || "", acres: deal.acres ?? null, asking: deal.asking ?? null,
        agent: ag.name || idea.agent || "", brokerage: ag.brokerage || "", phone: ag.phone || "",
        to, cc, subject, threadId: sent.threadId, delivery: "sent", sentAt: nowIso, followUpDue, sentBody: text,
        links: deal.links || {}, messages: [{ ...msg, first: true }], account: acct.email, sentBy: me.email,
      } });
    }
    if (idea.kind === "first" && idea.dealId) {
      // Same rule as Claude's checks: a first email moves a new deal to Agent contacted, unless Jay placed it himself.
      await db.rpc("sf_mark_contacting", { p_id: idea.dealId });
    }
    return { ok: true, messageId: sent.id, threadId: sent.threadId, from: acct.email, viewUrl };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!sentOk) { await release(msg); throw e; }
    // The email went out; never put it back in the queue. Record what failed afterwards.
    console.error("recorded with errors", ideaId, msg);
    await db.from("sf_ideas").update({ doc: { ...idea, state: "sent", sentAt: new Date().toISOString(), sentBy: me.email, sentFrom: acct.email, recordError: msg, sendingBy: null, sendingAt: null, prevState: null } }).eq("id", ideaId);
    return { ok: true, from: acct.email, warning: "Sent, but the dashboard couldn't record every detail. Claude's next check will pick up the thread." };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const db = admin();
  const u = new URL(req.url);
  try {
    if (req.method === "GET") {
      if (u.searchParams.has("state") || u.searchParams.has("code") || u.searchParams.has("error")) return await callback(db, u);
      return json({ ok: true, service: "sf-gmail" });
    }
    if (req.method !== "POST") return json({ error: "Use POST" }, 405);
    const me = await whoAmI(req, db);
    const body = await req.json().catch(() => ({}));
    switch (body.action) {
      case "status": return json(await getStatus(db, me));
      case "connect": return json(await connect(db, me, body));
      case "disconnect": return json(await disconnect(db, me, body));
      case "send": return json(await send(db, me, body));
      default: return json({ error: "Unknown action" }, 400);
    }
  } catch (e) {
    if (e instanceof Fail) return json({ error: e.message, code: e.code }, e.status);
    console.error(e);
    return json({ error: "Something went wrong on the server.", code: "server" }, 500);
  }
});
