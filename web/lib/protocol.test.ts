import { expect, test } from "vitest";
import {
  parse,
  peerMessageSchema,
  readCode,
  readName,
  safeName,
  serverMessageSchema,
  webLink,
} from "./protocol";

test("reads codes from typed text and links", () => {
  for (const input of ["MK007G19", " mk00-7g19 ", "mkoo 7gi9", "https://x.test/#MK007G19"])
    expect(readCode(input)).toBe("MK007G19");
  for (const input of ["", "MK007G1", "MK007G199", "MK007G1U", "https://x.test/"])
    expect(readCode(input)).toBeUndefined();
});

test("makes peer file names safe", () => {
  expect(safeName("../../etc/passwd")).toBe(".._.._etc_passwd");
  expect(safeName("annex\u202Efdp.exe")).toBe("annexfdp.exe");
  expect(safeName("\n\t")).toBe("file");
  expect(safeName("résumé 日本.pdf")).toBe("résumé 日本.pdf");
  expect(safeName("a".repeat(500) + ".txt")).toMatch(/a\.txt$/);
});

test("cleans device names", () => {
  expect(readName("  Ada's phone\u202E ")).toBe("Ada's phone");
  expect(readName("😀".repeat(50))).toBe("😀".repeat(40));
  expect(readName(" \n ")).toBeUndefined();
});

test("links are only web links", () => {
  expect(webLink(" https://example.com/a?b=1 ")).toBe("https://example.com/a?b=1");
  for (const input of ["javascript:alert(1)", "data:text/html,x", "see https://x.test", "http://"])
    expect(webLink(input)).toBeUndefined();
});

test("rejects malformed messages", () => {
  const id = "0".repeat(32);
  expect(parse(peerMessageSchema, "{")).toBeUndefined();
  expect(parse(peerMessageSchema, `{"type":"accept","id":"${id}","offset":-1}`)).toBeUndefined();
  expect(parse(peerMessageSchema, '{"type":"cancel","id":"../x"}')).toBeUndefined();
  expect(parse(serverMessageSchema, '{"type":"error","code":"nope"}')).toBeUndefined();
  expect(parse(serverMessageSchema, '{"type":"peer-left","peerId":"a"}')).toBeTruthy();
});
