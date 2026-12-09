import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, statSync, statfsSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { AcpError } from './errors.js'
import { acpSocketFilter } from './socket-filter.js'

export interface AcpLaunchSpec {
  executablePath: string
  argv: readonly string[]
  profile: AcpRuntimeProfile
}

/** Host-only configuration. None of these fields should come from a queued turn. */
export interface AcpRuntimeProfile {
  /** Dedicated read-only agent installation, containing the executable and any package files. */
  agentRoot: string
  /** Dedicated workspace. The agent sees it as /workspace. */
  workspaceRoot: string
  /** Dedicated vendor home for credentials and configuration. The agent sees it as /agent-home. */
  agentHome: string
  /** Worker state/key roots and other sensitive paths, including any custom locations. */
  protectedPaths: readonly string[]
  /** Defaults to an isolated namespace without network access. Never shares the Worker's network. */
  network?: {
    /** An administrator-provisioned, dedicated network namespace with the intended egress policy. */
    namespacePath: string
    /** Optional resolver configuration for that namespace, not the host resolver. */
    resolverPath?: string
  }
}

export const ACP_WORKSPACE = '/workspace'
const BWRAP = '/usr/bin/bwrap'
const NSENTER = '/usr/bin/nsenter'
const SYSTEM_ROOTS = ['/usr/bin', '/usr/lib']
const CA_CERTS = '/etc/ssl/certs/ca-certificates.crt'
const NSFS_MAGIC = 0x6e736673

function contains(parent: string, path: string): boolean {
  const suffix = relative(parent, path)
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('../')
}

function overlaps(a: string, b: string): boolean {
  return contains(a, b) || contains(b, a)
}

function canonicalPath(path: string, allowMissing = false): string {
  if (!isAbsolute(path) || path.includes('\0')) throw new AcpError('ACP_ISOLATION_UNAVAILABLE')
  try {
    return realpathSync(path)
  } catch (error) {
    if (!allowMissing || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const parent = dirname(path)
    return resolve(canonicalPath(parent, true), relative(parent, path))
  }
}

export function launchRestrictedAcp(spec: AcpLaunchSpec): ChildProcessByStdio<Writable, Readable, null> {
  const fds: number[] = []
  // Open mount sources before invoking the launcher; it consumes inherited FDs, not mutable host paths.
  const open = (path: string, directory = false): { childFd: number; hostFd: number } => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK |
      (directory ? constants.O_DIRECTORY : 0))
    fds.push(fd)
    return { childFd: fds.length + 2, hostFd: fd }
  }
  try {
    if (process.platform !== 'linux' || !spec.profile.protectedPaths.length) {
      throw new AcpError('ACP_ISOLATION_UNAVAILABLE')
    }
    const socketFilter = acpSocketFilter()
    accessSync(BWRAP, constants.X_OK)
    const profile = spec.profile
    const protectedPaths = [homedir(), userInfo().homedir, ...profile.protectedPaths]
      .map(path => canonicalPath(path, true))
    const [agentRoot, workspaceRoot, agentHome] = [
      canonicalPath(profile.agentRoot), canonicalPath(profile.workspaceRoot), canonicalPath(profile.agentHome),
    ] as const
    const roots = [agentRoot, workspaceRoot, agentHome]
    for (const [index, root] of roots.entries()) {
      if (roots.slice(0, index).some(other => overlaps(other, root)) ||
          protectedPaths.some(path => overlaps(path, root)) ||
          ['/proc', '/sys', '/dev', '/run', '/etc', '/usr'].some(path => overlaps(path, root))) {
        throw new AcpError('ACP_ISOLATION_UNAVAILABLE')
      }
    }
    const exe = canonicalPath(spec.executablePath)
    const sandboxExe = `/agent/${relative(agentRoot, exe)}`
    if (!contains(agentRoot, exe) || !statSync(exe).isFile() || !Array.isArray(spec.argv) ||
        spec.argv.length > 128 || spec.argv.some(arg => typeof arg !== 'string' || arg.includes('\0') || arg.length > 8192)) {
      throw new AcpError('ACP_ISOLATION_UNAVAILABLE')
    }
    accessSync(exe, constants.X_OK)

    const args = [
      '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
      '--cap-drop', 'ALL', '--die-with-parent', '--new-session', '--clearenv',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
      '--setenv', 'HOME', '/agent-home', '--setenv', 'PATH', '/agent/bin:/usr/bin',
      '--setenv', 'TMPDIR', '/tmp', '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'PWD', ACP_WORKSPACE,
    ]
    for (const path of SYSTEM_ROOTS) {
      const resolved = canonicalPath(path)
      if (protectedPaths.some(secret => overlaps(secret, resolved))) throw new AcpError('ACP_ISOLATION_UNAVAILABLE')
      args.push('--ro-bind-fd', String(open(resolved, true).childFd), path)
    }
    args.push('--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib')
    if (lstatSync('/usr/lib64', { throwIfNoEntry: false })) {
      const path = canonicalPath('/usr/lib64')
      if (protectedPaths.some(secret => overlaps(secret, path))) throw new AcpError('ACP_ISOLATION_UNAVAILABLE')
      args.push('--ro-bind-fd', String(open(path, true).childFd), '/usr/lib64', '--symlink', 'usr/lib64', '/lib64')
    }
    args.push('--ro-bind-fd', String(open(agentRoot, true).childFd), '/agent',
      '--bind-fd', String(open(workspaceRoot, true).childFd), ACP_WORKSPACE,
      '--bind-fd', String(open(agentHome, true).childFd), '/agent-home')

    const mountConfigFile = (source: string, target: string): void => {
      const path = canonicalPath(source)
      if (protectedPaths.some(secret => overlaps(secret, path))) throw new AcpError('ACP_ISOLATION_UNAVAILABLE')
      const { childFd, hostFd } = open(path)
      if (!fstatSync(hostFd).isFile()) throw new AcpError('ACP_ISOLATION_UNAVAILABLE')
      args.push('--ro-bind-fd', String(childFd), target)
    }
    if (profile.network) {
      accessSync(NSENTER, constants.X_OK)
      // Only a named namespace can opt into networking. Joining it must succeed before bwrap runs.
      if (!isAbsolute(profile.network.namespacePath) || dirname(profile.network.namespacePath) !== '/run/netns') {
        throw new AcpError('ACP_ISOLATION_UNAVAILABLE')
      }
      const { childFd, hostFd } = open(profile.network.namespacePath)
      const namespace = `/proc/self/fd/${hostFd}`
      if (statfsSync(namespace).type !== NSFS_MAGIC ||
          statSync('/proc/self/ns/net').ino === fstatSync(hostFd).ino) {
        throw new AcpError('ACP_ISOLATION_UNAVAILABLE')
      }
      const { resolverPath } = profile.network
      if (resolverPath !== undefined) mountConfigFile(resolverPath, '/etc/resolv.conf')
      mountConfigFile(CA_CERTS, CA_CERTS)
      args.unshift(`--net=/proc/self/fd/${childFd}`, '--', BWRAP)
    } else {
      args.push('--unshare-net')
    }
    const filterFd = 3 + fds.length
    args.push('--seccomp', String(filterFd), '--chdir', ACP_WORKSPACE, '--', sandboxExe, ...spec.argv)
    const child = spawn(profile.network ? NSENTER : BWRAP, args, {
      cwd: '/', env: {}, shell: false, stdio: ['pipe', 'pipe', 'ignore', ...fds, 'pipe'],
    }) as ChildProcessByStdio<Writable, Readable, null>
    const filterPipe = child.stdio[filterFd] as Writable
    filterPipe.on('error', () => child.kill('SIGKILL'))
    filterPipe.end(socketFilter)
    return child
  } catch {
    throw new AcpError('ACP_ISOLATION_UNAVAILABLE')
  } finally {
    for (const fd of fds) closeSync(fd)
  }
}