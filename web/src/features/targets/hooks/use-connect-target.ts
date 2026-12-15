import type { Target } from '@/shared/types/domain'
import { useNavigate } from '@tanstack/react-router'
import { useAppStore } from '@/store/app-store'

export function useConnectTarget() {
  const navigate = useNavigate()
  const openTab = useAppStore(state => state.openTerminalTab)

  return ({ kind, id, name }: Target) => {
    if (kind === 'http')
      return
    if (kind === 'rdp' || kind === 'vnc') {
      void navigate({ to: '/desktop/$targetName', params: { targetName: name } })
      return
    }
    openTab({ type: kind === 'ssh' ? 'terminal' : 'sql', kind, targetId: id, targetName: name })
    void navigate({ to: '/sessions' })
  }
}
