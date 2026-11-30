import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertStaticLinuxAgent, elfInterpreter, getTargetSpec } from '../../scripts/pack-remote-agent.mjs';

/** A minimal ELF64 little-endian image with the given program headers. */
function elf(headers) {
  const phoff = 64;
  const phentsize = 56;
  const dataStart = phoff + phentsize * headers.length;
  const payloads = headers.map((header) => Buffer.from(header.data ?? ''));
  const size = dataStart + payloads.reduce((sum, item) => sum + item.length, 0);
  const buffer = Buffer.alloc(size);
  buffer.writeUInt32BE(0x7f454c46, 0);
  buffer[4] = 2; // ELFCLASS64
  buffer[5] = 1; // little-endian
  buffer.writeBigUInt64LE(BigInt(phoff), 32);
  buffer.writeUInt16LE(phentsize, 54);
  buffer.writeUInt16LE(headers.length, 56);
  let cursor = dataStart;
  headers.forEach((header, index) => {
    const at = phoff + index * phentsize;
    buffer.writeUInt32LE(header.type, at);
    buffer.writeBigUInt64LE(BigInt(cursor), at + 8);
    buffer.writeBigUInt64LE(BigInt(payloads[index].length), at + 32);
    payloads[index].copy(buffer, cursor);
    cursor += payloads[index].length;
  });
  return buffer;
}

test('a Linux agent that requests a program loader is refused before it is packed or accepted', () => {
  const dynamicPie = elf([{ type: 6 }, { type: 3, data: '/lib/ld-musl-x86_64.so.1\0' }, { type: 1 }]);
  assert.equal(elfInterpreter(dynamicPie), '/lib/ld-musl-x86_64.so.1');
  assert.throws(() => assertStaticLinuxAgent(getTargetSpec('x86_64-unknown-linux-musl'), dynamicPie), /program interpreter \/lib\/ld-musl-x86_64\.so\.1/);
  assert.throws(() => assertStaticLinuxAgent(getTargetSpec('aarch64-unknown-linux-musl'), dynamicPie), /must be fully static/);
});

test('a fully static Linux agent, other platforms and non-ELF data pass the loader check', () => {
  const fullyStatic = elf([{ type: 1 }, { type: 1 }]);
  assert.equal(elfInterpreter(fullyStatic), null);
  assert.doesNotThrow(() => assertStaticLinuxAgent(getTargetSpec('x86_64-unknown-linux-musl'), fullyStatic));
  // macOS and Windows binaries are not ELF images and load their own way.
  assert.doesNotThrow(() => assertStaticLinuxAgent(getTargetSpec('aarch64-apple-darwin'), elf([{ type: 3, data: '/usr/lib/dyld\0' }])));
  assert.equal(elfInterpreter(Buffer.from('not an elf image at all, just test bytes for the packer')), null);
});
