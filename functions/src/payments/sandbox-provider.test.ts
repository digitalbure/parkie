import { describe, expect, it } from "vitest";
import { parseSandboxCallback, signBody } from "./sandbox-provider";

const secret = "s3cret";
const body = JSON.stringify({
  orderId: "order-0001",
  providerRef: "p1",
  outcome: "SUCCESS",
  amountCents: 300,
  feesCents: 9,
});

describe("sandbox callback verification", () => {
  it("accepts a correctly signed callback", () => {
    expect(parseSandboxCallback(body, signBody(body, secret), secret)).toEqual({
      ok: true,
      callback: {
        orderId: "order-0001",
        providerRef: "p1",
        outcome: "SUCCESS",
        amountCents: 300,
        feesCents: 9,
      },
    });
  });

  it.each([
    ["a missing signature", body, undefined, secret, "BAD_SIGNATURE"],
    ["a malformed signature", body, "xyz", secret, "BAD_SIGNATURE"],
    ["a signature from another secret", body, signBody(body, "other"), secret, "BAD_SIGNATURE"],
    ["a tampered body", body.replace("300", "1"), signBody(body, secret), secret, "BAD_SIGNATURE"],
    ["an unset secret", body, signBody(body, ""), "", "NO_SECRET"],
  ])("rejects %s", (_n, raw, sig, sec, reason) => {
    expect(parseSandboxCallback(raw, sig, sec)).toEqual({ ok: false, reason });
  });

  it.each([
    ["not JSON", "nope", "BAD_JSON"],
    [
      "a missing field",
      JSON.stringify({ orderId: "o", providerRef: "p", outcome: "SUCCESS" }),
      "BAD_PAYLOAD",
    ],
    [
      "a float amount",
      JSON.stringify({ orderId: "o", providerRef: "p", outcome: "SUCCESS", amountCents: 1.5 }),
      "BAD_PAYLOAD",
    ],
    [
      "a negative amount",
      JSON.stringify({ orderId: "o", providerRef: "p", outcome: "SUCCESS", amountCents: -1 }),
      "BAD_PAYLOAD",
    ],
    [
      "an unknown outcome",
      JSON.stringify({ orderId: "o", providerRef: "p", outcome: "MAYBE", amountCents: 1 }),
      "BAD_PAYLOAD",
    ],
  ])("rejects a signed but invalid body: %s", (_n, raw, reason) => {
    expect(parseSandboxCallback(raw, signBody(raw, secret), secret)).toEqual({ ok: false, reason });
  });
});
