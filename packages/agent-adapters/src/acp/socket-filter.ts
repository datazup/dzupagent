import { AcpError } from './errors.js'

const architectures = {
  x64: { audit: 0xc000003e, socket: 41, socketpair: 53 },
  arm64: { audit: 0xc00000b7, socket: 198, socketpair: 199 },
} as const

/** Classic BPF for bwrap --seccomp. Socket pairs for local subprocess stdio remain usable. */
export function acpSocketFilter(): Buffer {
  const arch = architectures[process.arch as keyof typeof architectures]
  if (!arch) throw new AcpError('ACP_ISOLATION_UNAVAILABLE')
  const instructions = [
    // seccomp_data.arch and .nr. Reject alternate ABIs (including x32).
    [0x20, 0, 0, 4],
    [0x15, 1, 0, arch.audit],
    [0x06, 0, 0, 0x80000000], // KILL_PROCESS
    [0x20, 0, 0, 0],
    [0x35, 11, 0, 0x40000000],
    [0x15, 10, 0, 425], // io_uring_setup can otherwise bypass socket filtering
    [0x15, 0, 3, arch.socket],
    [0x20, 0, 0, 16], // seccomp_data.args[0], the socket address family
    // Allow IPv4/IPv6 only. In particular, filesystem Unix sockets still cross net namespaces.
    [0x15, 8, 0, 2],
    [0x15, 7, 6, 10],
    // Only connected Unix stream pairs for stdio, not reconnectable datagram pairs.
    [0x15, 0, 6, arch.socketpair],
    [0x20, 0, 0, 16],
    [0x15, 0, 3, 1],
    [0x20, 0, 0, 24], // seccomp_data.args[1], socket type and flags
    [0x54, 0, 0, 0x0f],
    [0x15, 1, 0, 1],
    [0x06, 0, 0, 0x00050001], // ERRNO | EPERM
    [0x06, 0, 0, 0x7fff0000], // ALLOW
  ] as const
  const bytes = Buffer.alloc(instructions.length * 8)
  for (const [i, [op, yes, no, operand]] of instructions.entries()) {
    bytes.writeUInt16LE(op, i * 8)
    bytes.writeUInt8(yes, i * 8 + 2)
    bytes.writeUInt8(no, i * 8 + 3)
    bytes.writeUInt32LE(operand, i * 8 + 4)
  }
  return bytes
}