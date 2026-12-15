import type { TargetKind } from '@/shared/types/domain'

export const PROTOCOL_OPTIONS: { value: TargetKind, label: string }[] = [
  { value: 'ssh', label: 'SSH' },
  { value: 'mysql', label: 'MySQL' },
  { value: 'postgres', label: 'PostgreSQL' },
  { value: 'http', label: 'HTTP' },
  { value: 'rdp', label: 'RDP' },
  { value: 'vnc', label: 'VNC' },
]
