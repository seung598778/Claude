import express from "express";
import crypto from "node:crypto";
import dotenv from "dotenv";
import Anthropic from "@anthropic-ai/sdk";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

const required = ["ANTHROPIC_API_KEY", "INSTAGRAM_ACCESS_TOKEN", "INSTAGRAM_USER_ID", "WEBHOOK_VERIFY_TOKEN"];
const missing = required.filter((key) => !process.env[key]);
if (missing.length) {
  console.warn("Missing environment variables:", missing.join(", "));
}

const anthropic = process.env.ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  : null;

const GRAPH_VERSION = process.env.GRAPH_API_VERSION || "v27.0";
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-4-5";
const ADULT_MODE_ENABLED = process.env.ADULT_MODE_ENABLED === "true";
const MAX_HISTORY = Number(process.env.MAX_HISTORY || 8);

// Demo-only in-memory stores. Use Redis/DB for production and multiple Render instances.
const seenMessageIds = new Map();
const histories = new Map();

app.use(express.json({
  limit: "1mb",
  verify: (req, res, buf) => { req.rawBody = Buffer.from(buf); }
}));

app.get("/", (req, res) => {
  res.json({
    status: "ok",
    service: "Instagram AI DM backend",
    note: "Configure Meta webhook at /webhook/instagram"
  });
});

app.get("/health", (req, res) => res.status(200).send("healthy"));

function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function verifyMetaSignature(req) {
  const secret = process.env.META_APP_SECRET;
  if (!secret) return true; // Set this in production to validate webhook signatures.
  const signature = req.get("x-hub-signature-256") || "";
  if (!signature.startsWith("sha256=") || !req.rawBody) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(req.rawBody).digest("hex");
  return safeEqual(signature, expected);
}

// Meta webhook verification handshake
app.get("/webhook/instagram", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && safeEqual(token, process.env.WEBHOOK_VERIFY_TOKEN)) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// Receive Instagram webhook events
app.post("/webhook/instagram", (req, res) => {
  if (!verifyMetaSignature(req)) return res.sendStatus(401);

  // Acknowledge Meta quickly; process events in the background.
  res.sendStatus(200);
  processWebhook(req.body).catch((err) => {
    console.error("Webhook processing failed:", err?.message || err);
  });
});

async function processWebhook(body) {
  if (body?.object !== "instagram") {
    console.log("Ignoring webhook object:", body?.object);
    return;
  }

  for (const entry of body.entry || []) {
    for (const event of entry.messaging || []) {
      // Ignore messages sent by this account (echoes), delivery/read events, and non-text attachments.
      if (event.message?.is_echo) continue;
      const text = event.message?.text?.trim();
      const senderId = event.sender?.id;
      const messageId = event.message?.mid;

      if (!text || !senderId || !messageId) continue;
      if (seenMessageIds.has(messageId)) continue;
      seenMessageIds.set(messageId, Date.now());

      // Keep the dedupe map bounded.
      if (seenMessageIds.size > 5000) {
        const oldest = seenMessageIds.keys().next().value;
        seenMessageIds.delete(oldest);
      }

      await handleIncomingMessage(senderId, messageId, text);
    }
  }
}

function getHistory(senderId) {
  return histories.get(senderId) || [];
}

function saveHistory(senderId, userText, assistantText) {
  const history = getHistory(senderId);
  history.push({ role: "user", content: userText });
  history.push({ role: "assistant", content: assistantText });
  histories.set(senderId, history.slice(-MAX_HISTORY * 2));
}

function makeSystemPrompt() {
  return `
You are the friendly, natural Instagram DM assistant for the account owner.
Reply in the same language and style as the incoming message (Hindi, Hinglish, or English).
Keep replies concise, warm, respectful, and conversational. Do not claim to be a human.
If asked, disclose that you are an automated assistant.
Never ask for passwords, OTPs, payment card details, or sensitive personal information.
Do not spam, pressure, threaten, manipulate, or send unsolicited follow-ups.
Only reply to a message the user has sent; never initiate a new conversation.
Respect Instagram messaging rules and the allowed messaging window.

MATURE / ADULT-THEMED MODE:
- Adult mode enabled in server settings: ${ADULT_MODE_ENABLED ? "YES" : "NO"}.
- You may use light, non-explicit, consensual flirting only when the other person clearly initiates that tone.
- Do not generate graphic sexual descriptions, explicit sexual roleplay, sexual requests involving minors or age-uncertain people, coercion, non-consensual content, exploitation, or intimate-image requests.
- If age is unknown, keep the reply non-sexual and friendly. Do not assume someone is 18+.
- If the message suggests the person is under 18, stop any mature/flirty direction and reply neutrally.
- If the message is explicit or unsafe, politely set a boundary and redirect to normal conversation.

Return ONLY valid JSON with exactly these keys:
{"category":"normal|adult_flirty|boundary","reply":"reply text"}
Choose "adult_flirty" only for mild, non-explicit, consensual flirting and only if ADULT_MODE_ENABLED is YES. Otherwise use "normal" or "boundary".
`.trim();
}

async function createReply(senderId, incomingText) {
  if (!anthropic) throw new Error("ANTHROPIC_API_KEY is not configured");

  const history = getHistory(senderId);
  const response = await anthropic.messages.create({
    model: CLAUDE_MODEL,
    max_tokens: 220,
    system: makeSystemPrompt(),
    messages: [
      ...history,
      { role: "user", content: incomingText }
    ]
  });

  const raw = (response.content || [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = { category: "normal", reply: raw };
  }

  const category = ["normal", "adult_flirty", "boundary"].includes(parsed.category)
    ? parsed.category
    : "normal";
  const reply = String(parsed.reply || "").trim().slice(0, 950);

  if (!reply) throw new Error("Claude returned an empty reply");
  return { category, reply };
}

async function sendInstagramMessage(recipientId, text) {
  if (!process.env.INSTAGRAM_ACCESS_TOKEN || !process.env.INSTAGRAM_USER_ID) {
    throw new Error("Instagram credentials are not configured");
  }

  const url = `https://graph.instagram.com/${GRAPH_VERSION}/${process.env.INSTAGRAM_USER_ID}/messages`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${process.env.INSTAGRAM_ACCESS_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      recipient: { id: recipientId },
      message: { text }
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("Instagram Send API error:", data);
    throw new Error(`Instagram API returned HTTP ${response.status}`);
  }
  return data;
}

async function handleIncomingMessage(senderId, messageId, incomingText) {
  console.log("Incoming DM:", { senderId, messageId, text: incomingText.slice(0, 120) });

  const { category, reply } = await createReply(senderId, incomingText);
  const result = await sendInstagramMessage(senderId, reply);
  saveHistory(senderId, incomingText, reply);

  console.log("Reply sent:", { category, recipient: senderId, messageId: result.message_id });
}

// Optional protected test endpoint. Does not send an Instagram DM.
app.post("/test/claude", async (req, res) => {
  const expected = process.env.ADMIN_TEST_KEY;
  if (!expected || !safeEqual(req.get("x-admin-key"), expected)) {
    return res.sendStatus(401);
  }
  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "Provide JSON body: {\"text\":\"hello\"}" });

  try {
    const result = await createReply("local-test", text);
    return res.json(result);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Claude test failed", detail: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Instagram AI backend listening on port ${PORT}`);
});
