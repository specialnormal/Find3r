import { expect, it } from "@effect/vitest"

import { ClientKey, IsBlockedEndpoint } from "./address.usecase"

it("blocks link-local and metadata addresses in every spelling", () => {
  const host = [
    "169.254.169.254",
    "169.254.0.1",
    "169.254.169.254.",
    "2852039166",
    "0xa9fea9fe",
    "0xA9.0xFE.0xA9.0xFE",
    "0251.0376.0251.0376",
    "169.254.43518",
    "169.16689662",
    "\uff11\uff16\uff19.254.169.254",
    "100.100.100.200",
    "192.0.0.192",
    "168.63.129.16",
    "[::ffff:169.254.169.254]",
    "[::ffff:a9fe:a9fe]",
    "[0:0:0:0:0:FFFF:A9FE:A9FE]",
    "[::169.254.169.254]",
    "[::ffff:0:169.254.169.254]",
    "[64:ff9b::169.254.169.254]",
    "[64:ff9b:1::169.254.169.254]",
    "[2002:a9fe:a9fe::1]",
    "[fe80::1]",
    "[febf::1]",
    "[fd00:ec2::254]",
    "[fd20:ce::254]",
    "metadata.google.internal",
    "METADATA.google.internal.",
    "google.internal",
    "metadata",
    "instance-data.ec2.internal"
  ]
  expect(host.filter((value) => !IsBlockedEndpoint(`http://${value}:80/latest`))).toEqual([])
})

it("leaves ordinary servers alone, private networks included", () => {
  const host = [
    "s3.amazonaws.com",
    "nas.local",
    "127.0.0.1",
    "[::1]",
    "192.168.1.5",
    "10.0.0.1",
    "100.100.100.201",
    "169.253.1.1",
    "169.254.example.com",
    "[fd00::1]",
    "[fec0::1]",
    "[2001:db8::a9fe:a9fe]",
    "[::ffff:10.0.0.1]",
    "metadata.example.com"
  ]
  expect(host.filter((value) => IsBlockedEndpoint(`https://${value}`))).toEqual([])
})

it("counts one IPv6 network and one mapped IPv4 address as one client", () => {
  expect(ClientKey("2001:db8:1:2:aaaa::1")).toBe(ClientKey("2001:db8:1:2:bbbb:0:0:9"))
  expect(ClientKey("2001:db8:1:2::1")).not.toBe(ClientKey("2001:db8:1:3::1"))
  expect(ClientKey("::ffff:10.0.0.1")).toBe(ClientKey("10.0.0.1"))
  expect(ClientKey("::ffff:10.0.0.1")).not.toBe(ClientKey("::ffff:10.0.0.2"))
  expect(ClientKey("fe80::1%en0")).toBe("fe80::1%en0")
  expect(ClientKey("unix")).toBe("unix")
})
