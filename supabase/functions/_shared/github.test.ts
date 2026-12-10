import { assertEquals } from "jsr:@std/assert@1";
import { verifySignature } from "./github.ts";

async function sign(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  return "sha256=" + Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.test("verifySignature accepts the right signature and rejects others", async () => {
  Deno.env.set("GITHUB_WEBHOOK_SECRET", "s3cret");
  try {
    const body = '{"action":"opened"}';
    const good = await sign("s3cret", body);
    assertEquals(await verifySignature(body, good), true);
    assertEquals(await verifySignature(body + " ", good), false);
    assertEquals(await verifySignature(body, await sign("other", body)), false);
    assertEquals(await verifySignature(body, good.replace("sha256=", "sha1=")), false);
    assertEquals(await verifySignature(body, null), false);
  } finally {
    Deno.env.delete("GITHUB_WEBHOOK_SECRET");
  }
});

Deno.test("verifySignature accepts unsigned payloads only when no secret is set", async () => {
  Deno.env.delete("GITHUB_WEBHOOK_SECRET");
  assertEquals(await verifySignature("{}", null), true);
});
