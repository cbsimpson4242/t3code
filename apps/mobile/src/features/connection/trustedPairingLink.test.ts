import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({ extra: {} as Record<string, unknown> }));

vi.mock("expo-constants", () => ({
  default: {
    get expoConfig() {
      return { extra: harness.extra };
    },
  },
}));

import {
  parseTrustedPairingHosts,
  trustedPairingHosts,
  trustedPairingLinkHost,
} from "./trustedPairingLink";

const TRUSTED = ["*.tailnet.example", "desk.example.test"];

it("keeps exact hostnames and `*.` domain wildcards, and drops anything else", () => {
  expect(
    parseTrustedPairingHosts(
      " *.Tailnet.Example. ,desk.example.test, *, *.com, localhost, https://x.example.test, a..b ",
    ),
  ).toEqual(["*.tailnet.example", "desk.example.test"]);
  expect(parseTrustedPairingHosts(["desk.example.test", 7, null])).toEqual(["desk.example.test"]);
  expect(parseTrustedPairingHosts(undefined)).toEqual([]);
});

it("reads the trusted hosts from the build's app config", () => {
  harness.extra = { trustedPairingHosts: ["*.tailnet.example"] };
  expect(trustedPairingHosts()).toEqual(["*.tailnet.example"]);
  expect(trustedPairingLinkHost("https://desk.tailnet.example:9468/pair#token=abc")).toBe(
    "desk.tailnet.example:9468",
  );
  harness.extra = {};
  expect(trustedPairingHosts()).toEqual([]);
  expect(trustedPairingLinkHost("https://desk.tailnet.example:9468/pair#token=abc")).toBeNull();
});

it.each([
  ["https://desk.tailnet.example:9468/pair#token=abc", "desk.tailnet.example:9468"],
  ["https://DESK.tailnet.example/pair?token=abc", "desk.tailnet.example"],
  ["https://desk.example.test/pair#token=abc", "desk.example.test"],
  // A hosted pairing link is judged by the server its token goes to.
  [
    "https://app.t3.codes/pair?host=https%3A%2F%2Fdesk.tailnet.example%3A9468#token=abc",
    "desk.tailnet.example:9468",
  ],
])("trusts %s as %s", (pairingUrl, host) => {
  expect(trustedPairingLinkHost(pairingUrl, TRUSTED)).toBe(host);
});

it.each([
  // Not on the list, or only looks like it.
  "https://attacker.example.net/pair#token=abc",
  "https://tailnet.example/pair#token=abc",
  "https://badtailnet.example/pair#token=abc",
  "https://desk.tailnet.example.attacker.net/pair#token=abc",
  "https://other.example.test/pair#token=abc",
  "https://app.t3.codes/pair?host=https%3A%2F%2Fattacker.example.net#token=abc",
  // A trusted name over plain HTTP, or hiding behind user info.
  "http://desk.tailnet.example:9468/pair#token=abc",
  "https://user@desk.tailnet.example/pair#token=abc",
  // Not a usable pairing link.
  "https://desk.tailnet.example/pair",
  "desk.tailnet.example#token=abc",
  "",
])("does not trust %j", (pairingUrl) => {
  expect(trustedPairingLinkHost(pairingUrl, TRUSTED)).toBeNull();
});

it("trusts nothing when the build sets no hosts", () => {
  expect(trustedPairingLinkHost("https://desk.tailnet.example/pair#token=abc", [])).toBeNull();
});
