import type {
  AdminTarget,
  AdminTargetDataRequest,
  AdminTargetOptions,
  TargetAccountMetadata,
  TargetStatusInfo,
  UserTargetKind,
  UserTargetSnapshot,
} from '@/shared/lib/api/targets'
import type { LiveSession, Target, TargetHealth, TargetKind } from '@/shared/types/domain'
import type { InlineAuth, TargetDraft } from '@/shared/types/drafts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useIsAdmin } from '@/shared/hooks/use-info'
import { ApiError } from '@/shared/lib/api/http'
import { listTargetGroups } from '@/shared/lib/api/target-groups'
import {
  addTargetRole,
  checkTargets,
  createAdminTarget,
  deleteAdminTarget,
  deleteTargetRole,
  getAdminTarget,
  listAdminTargets,
  listTargetAccountChoices,
  listTargetRoleAccounts,
  listTargetRoles,
  listTargetStatuses,
  listUserTargets,
  setTargetRoleAccount,
  updateAdminTarget,
} from '@/shared/lib/api/targets'

export type TargetWithAccounts = Target & { accounts?: TargetAccountMetadata[], inlineAuth?: InlineAuth }

function apiKindToDomainKind(kind: AdminTargetOptions['kind'] | UserTargetKind): TargetKind {
  switch (kind) {
    case 'Ssh': return 'ssh'
    case 'MySql': return 'mysql'
    case 'Postgres': return 'postgres'
    case 'Http': return 'http'
    case 'Rdp': return 'rdp'
    case 'Vnc': return 'vnc'
    default: return 'ssh'
  }
}

function extractEndpoint(options: AdminTargetOptions): { host: string, port: number, user: string } {
  switch (options.kind) {
    case 'Ssh':
    case 'MySql':
    case 'Postgres':
    case 'Rdp':
      return { host: options.host, port: options.port, user: options.username }
    case 'Vnc':
      return { host: options.host, port: options.port, user: '' }
    case 'Http':
      return { host: options.url, port: 0, user: '' }
    default:
      return { host: '', port: 0, user: '' }
  }
}

async function listGroupNames(signal?: AbortSignal): Promise<Map<string, string>> {
  const groups = await listTargetGroups(signal)
  return new Map(groups.map(group => [group.id, group.name]))
}

// Mutation results skip the group lookup; the list is refetched on success.
function adminTargetToDomain(target: AdminTarget, groupNames = new Map<string, string>()): TargetWithAccounts {
  const { host, port, user } = extractEndpoint(target.options)
  const readonly = (target.options.kind === 'MySql' || target.options.kind === 'Postgres')
    ? !!target.options.readonly
    : false
  return {
    id: target.id,
    name: target.name,
    kind: apiKindToDomainKind(target.options.kind),
    host,
    port,
    user,
    group: target.group_id ?? '',
    groupName: target.group_id ? groupNames.get(target.group_id) ?? '' : '',
    description: target.description,
    readonly,
    flavor: target.options.kind === 'Http' ? target.options.flavor : undefined,
    tls: 'tls' in target.options ? target.options.tls : undefined,
    domain: target.options.kind === 'Rdp' ? target.options.domain ?? '' : undefined,
    verifyTls: target.options.kind === 'Rdp' ? target.options.verify_tls : undefined,
    recordKeystrokes: target.options.kind === 'Rdp' || target.options.kind === 'Vnc'
      ? target.options.record_keystrokes
      : undefined,
    accounts: target.accounts,
    inlineAuth: inlineAuthFromOptions(target.options),
  }
}

// Read endpoints return inline credentials with blank secrets; only the
// method survives.
function inlineAuthFromOptions(options: AdminTargetOptions): InlineAuth {
  switch (options.kind) {
    case 'Ssh':
      return options.auth.kind === 'PublicKey'
        ? { method: 'key', privateKey: '', passphrase: '' }
        : { method: 'password', password: '' }
    case 'Http':
      return (options.upstream_auth as { kind?: string }).kind === 'BearerToken'
        ? { method: 'bearer', token: '' }
        : { method: 'none' }
    case 'MySql':
    case 'Postgres':
    case 'Rdp':
    case 'Vnc':
      return { method: 'password', password: '' }
  }
}

export function toTargetHealth(info: Omit<TargetStatusInfo, 'target_id'> | null | undefined): TargetHealth | null {
  if (!info)
    return null
  return {
    reachable: info.reachable,
    latencyMs: info.latency_ms ?? null,
    error: info.error ?? null,
    checkedAt: info.checked_at,
  }
}

function userSnapshotToDomain(snapshot: UserTargetSnapshot): Target {
  return {
    id: snapshot.name,
    name: snapshot.name,
    kind: apiKindToDomainKind(snapshot.kind),
    host: '',
    port: 0,
    user: '',
    group: snapshot.group?.id ?? '',
    groupName: snapshot.group?.name ?? '',
    description: snapshot.description,
    readonly: false,
    status: toTargetHealth(snapshot.status),
  }
}

function domainKindToOptions(draft: Pick<TargetDraft, 'kind' | 'host' | 'port' | 'user' | 'flavor' | 'readonly' | 'inlineAuth' | 'domain' | 'verifyTls' | 'recordKeystrokes'>): AdminTargetOptions {
  const auth = draft.inlineAuth
  const password = auth?.method === 'password' && auth.password ? auth.password : undefined
  switch (draft.kind) {
    case 'ssh':
      return {
        kind: 'Ssh',
        host: draft.host,
        port: draft.port,
        username: draft.user,
        auth: auth?.method === 'key'
          ? { kind: 'PublicKey', private_key_pem: auth.privateKey || undefined, passphrase: auth.passphrase || undefined }
          : { kind: 'Password', password: password ?? '' },
      }
    case 'mysql':
      return {
        kind: 'MySql',
        host: draft.host,
        port: draft.port,
        username: draft.user,
        password,
        tls: { mode: 'Preferred', verify: false },
        readonly: !!draft.readonly,
      }
    case 'postgres':
      return {
        kind: 'Postgres',
        host: draft.host,
        port: draft.port,
        username: draft.user,
        password,
        tls: { mode: 'Preferred', verify: false },
        readonly: !!draft.readonly,
      }
    case 'http': {
      // draft.host holds the full upstream URL for HTTP targets (the form
      // shows a URL field). Preserve the user's scheme; only prepend a
      // default when none was given.
      const url = /^https?:\/\//i.test(draft.host) ? draft.host : `https://${draft.host}`
      // TLS mode must match the scheme: an http:// upstream with
      // tls.mode=Required is rejected by the backend.
      const isHttps = url.toLowerCase().startsWith('https://')
      return {
        kind: 'Http',
        url,
        tls: { mode: isHttps ? 'Required' : 'Disabled', verify: false },
        upstream_auth: auth?.method === 'bearer' ? { kind: 'BearerToken', token: auth.token } : { kind: 'None' },
        flavor: draft.flavor ?? 'generic',
      }
    }
    case 'rdp':
      return {
        kind: 'Rdp',
        host: draft.host,
        port: draft.port,
        username: draft.user,
        domain: draft.domain || undefined,
        password,
        verify_tls: draft.verifyTls ?? true,
        record_keystrokes: !!draft.recordKeystrokes,
      }
    case 'vnc':
      return {
        kind: 'Vnc',
        host: draft.host,
        port: draft.port,
        password,
        record_keystrokes: !!draft.recordKeystrokes,
      }
    default:
      throw new ApiError(400, `Unsupported target kind: ${String(draft.kind)}`, null)
  }
}

function draftToApiRequest(draft: TargetDraft): AdminTargetDataRequest {
  const accounts = draft.accounts?.map(a => ({
    account_id: a.account_id,
    role: a.role,
  }))
  return {
    name: draft.name,
    description: draft.description || undefined,
    options: domainKindToOptions(draft),
    accounts,
    group_id: draft.group || undefined,
  }
}

// Reconcile target-role bindings to the desired set (role ids).
async function syncTargetRoles(targetId: string, desiredRoleIds: string[]): Promise<void> {
  const current = await listTargetRoles(targetId)
  const currentIds = new Set(current.map(role => role.id))
  const desired = new Set(desiredRoleIds)
  await Promise.all([
    ...desiredRoleIds.filter(id => !currentIds.has(id)).map(async id => addTargetRole(targetId, id)),
    ...current.filter(role => !desired.has(role.id)).map(async role => deleteTargetRole(targetId, role.id)),
  ])
}

export function useTargetRoles(targetId: string | undefined) {
  return useQuery({
    queryKey: ['targets', targetId ?? null, 'roles'],
    queryFn: async ({ signal }) => listTargetRoles(targetId as string, signal),
    enabled: typeof targetId === 'string' && targetId.length > 0,
  })
}

export function useTargetRoleAccounts(targetId: string | undefined) {
  return useQuery({
    queryKey: ['targets', targetId ?? null, 'role-accounts'],
    queryFn: async ({ signal }) => listTargetRoleAccounts(targetId as string, signal),
    enabled: typeof targetId === 'string' && targetId.length > 0,
  })
}

export function useSetTargetRoleAccount(targetId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ roleId, accountId }: { roleId: string, accountId: number | null }) =>
      setTargetRoleAccount(targetId, roleId, accountId),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['targets', targetId, 'role-accounts'] })
    },
  })
}

/** Accounts the signed-in user must choose between to connect to a target. */
export function useTargetAccountChoices(targetName: string) {
  return useQuery({
    queryKey: ['targets', 'account-choices', targetName],
    queryFn: async ({ signal }) => listTargetAccountChoices(targetName, signal),
    staleTime: 0,
  })
}

export function useTargets() {
  const isAdmin = useIsAdmin()
  return useQuery<Target[]>({
    queryKey: ['targets'],
    queryFn: async ({ signal }) => {
      if (isAdmin) {
        const [list, groupNames] = await Promise.all([listAdminTargets(signal), listGroupNames(signal)])
        return list.map(target => adminTargetToDomain(target, groupNames))
      }
      const list = await listUserTargets(signal)
      return list.map(userSnapshotToDomain)
    },
  })
}

const MY_TARGETS_KEY = ['targets', 'mine'] as const

/**
 * Targets the signed-in user's roles grant, the same set the gateway lets
 * them connect to. Admins get the admin view of those targets (address,
 * accounts), never the whole catalogue.
 */
async function fetchMyTargets(isAdmin: boolean, signal: AbortSignal): Promise<TargetWithAccounts[]> {
  const mine = await listUserTargets(signal)
  if (!isAdmin)
    return mine.map(userSnapshotToDomain)
  const [list, groupNames] = await Promise.all([listAdminTargets(signal), listGroupNames(signal)])
  const granted = new Map(mine.map(target => [target.name, target]))
  return list
    .filter(target => granted.has(target.name))
    .map(target => ({ ...adminTargetToDomain(target, groupNames), status: toTargetHealth(granted.get(target.name)?.status) }))
}

const TARGET_STATUS_KEY = ['targets', 'status'] as const

/** Last reachability check per target id (admin). */
export function useTargetStatuses() {
  return useQuery<Map<string, TargetHealth>>({
    queryKey: TARGET_STATUS_KEY,
    queryFn: async ({ signal }) => {
      const list = await listTargetStatuses(signal)
      return new Map(list.map(info => [info.target_id, toTargetHealth(info)!]))
    },
  })
}

export function useCheckTargets() {
  const qc = useQueryClient()
  return useMutation({
    // The gateway takes at most 200 targets per request.
    mutationFn: async (targetIds: string[]) => {
      const results: TargetStatusInfo[] = []
      for (let i = 0; i < targetIds.length; i += 200)
        results.push(...await checkTargets(targetIds.slice(i, i + 200)))
      return results
    },
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: TARGET_STATUS_KEY }),
        qc.invalidateQueries({ queryKey: MY_TARGETS_KEY }),
      ])
    },
  })
}

export function useMyTargets() {
  const isAdmin = useIsAdmin()
  return useQuery<TargetWithAccounts[]>({
    queryKey: MY_TARGETS_KEY,
    queryFn: async ({ signal }) => fetchMyTargets(isAdmin, signal),
  })
}

export function useMyTarget(id: string | undefined) {
  const isAdmin = useIsAdmin()
  return useQuery<TargetWithAccounts[], Error, TargetWithAccounts | null>({
    queryKey: MY_TARGETS_KEY,
    queryFn: async ({ signal }) => fetchMyTargets(isAdmin, signal),
    select: list => list.find(target => target.id === id) ?? null,
    enabled: typeof id === 'string',
  })
}

export function useFrequentTargets(limit: number = 5) {
  const qc = useQueryClient()
  const targetsQuery = useMyTargets()
  return useQuery<Target[]>({
    queryKey: ['targets', 'frequent', limit],
    queryFn: async () => {
      const targets = targetsQuery.data ?? qc.getQueryData<Target[]>(MY_TARGETS_KEY) ?? []
      if (targets.length === 0)
        return []
      const mine = qc.getQueryData<LiveSession[]>(['sessions', 'mine']) ?? []
      const counts = new Map<string, number>()
      for (const session of mine) {
        const key = session.target
        if (typeof key === 'string')
          counts.set(key, (counts.get(key) ?? 0) + 1)
      }
      if (counts.size === 0)
        return targets.slice(0, limit)
      return [...targets]
        .sort((a, b) => (counts.get(b.name) ?? 0) - (counts.get(a.name) ?? 0))
        .slice(0, limit)
    },
    enabled: !targetsQuery.isLoading,
  })
}

export function useTarget(id: string | undefined) {
  const isAdmin = useIsAdmin()
  const qc = useQueryClient()
  return useQuery<TargetWithAccounts | null>({
    queryKey: ['targets', id ?? null],
    queryFn: async ({ signal }) => {
      if (!id)
        return null
      if (isAdmin) {
        const [target, groupNames] = await Promise.all([getAdminTarget(id, signal), listGroupNames(signal)])
        return adminTargetToDomain(target, groupNames)
      }
      const cached = qc.getQueryData<Target[]>(['targets']) ?? []
      return cached.find(item => item.id === id) ?? null
    },
    enabled: typeof id === 'string',
  })
}

export function useCreateTarget() {
  const qc = useQueryClient()
  return useMutation<Target, ApiError, TargetDraft & { roleIds?: string[] }>({
    mutationFn: async ({ roleIds, ...draft }) => {
      const req = draftToApiRequest(draft)
      const created = await createAdminTarget(req)
      if (roleIds && roleIds.length > 0)
        await syncTargetRoles(created.id, roleIds)
      return adminTargetToDomain(created)
    },
    onSuccess: async () => { void qc.invalidateQueries({ queryKey: ['targets'] }) },
  })
}

function targetUpdateRequest(existing: AdminTarget, patch: Partial<TargetDraft>): AdminTargetDataRequest {
  const draft: TargetDraft = { ...adminTargetToDomain(existing), ...patch, accounts: patch.accounts }
  if (draft.accounts?.length) {
    const primary = draft.accounts[0]?.account_id
    const secondary = existing.accounts.filter(a => a.role !== 'primary' && a.account_id !== primary)
    draft.accounts = [...draft.accounts, ...secondary]
    draft.user = ''
    draft.domain = undefined
    draft.inlineAuth = undefined
  }

  const request = draftToApiRequest(draft)
  const stored = existing.options
  // The form only models part of each protocol's configuration.
  const options: AdminTargetOptions = { ...stored, ...request.options }
  if ('tls' in options && 'tls' in stored) {
    const changedScheme = options.kind === 'Http' && stored.kind === 'Http'
      && options.url.split(':')[0] !== stored.url.split(':')[0]
    options.tls = changedScheme ? { ...stored.tls, mode: options.tls.mode } : stored.tls
  }
  if (options.kind === 'Http' && stored.kind === 'Http') {
    if (draft.accounts?.length)
      options.ca_certificate = undefined
    else if (!patch.inlineAuth)
      options.upstream_auth = stored.upstream_auth
  }
  return { ...request, options, rate_limit_bytes_per_second: existing.rate_limit_bytes_per_second }
}

export function useUpdateTarget() {
  const qc = useQueryClient()
  return useMutation<Target | null, ApiError, { id: string, patch: Partial<TargetDraft>, roleIds?: string[] }>({
    mutationFn: async ({ id, patch, roleIds }) => {
      const existing = await getAdminTarget(id)
      const req = targetUpdateRequest(existing, patch)
      const updated = await updateAdminTarget(id, req)
      if (roleIds)
        await syncTargetRoles(id, roleIds)
      return adminTargetToDomain(updated)
    },
    onSuccess: async () => { void qc.invalidateQueries({ queryKey: ['targets'] }) },
  })
}

export function useDeleteTarget() {
  const qc = useQueryClient()
  return useMutation<{ id: string }, ApiError, string>({
    mutationFn: async (id) => {
      await deleteAdminTarget(id)
      return { id }
    },
    onSuccess: async () => { void qc.invalidateQueries({ queryKey: ['targets'] }) },
  })
}
