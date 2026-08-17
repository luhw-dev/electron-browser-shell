import { ExtensionContext } from '../context'
import { ExtensionEvent } from '../router'

// Whether a granted host pattern covers a requested one. Chrome's contains()
// does pattern subset matching, not literal comparison — an extension holding
// the all-hosts https pattern already has access to any specific https origin.
function originCovers(granted: string, requested: string): boolean {
  if (granted === '<all_urls>') return true
  if (granted === requested) return true
  const parse = (pattern: string) => {
    const match = /^(\*|[a-z][a-z0-9+.-]*):\/\/(\*|(?:\*\.)?[^/*]+)(\/.*)?$/.exec(pattern)
    if (!match) return null
    return { scheme: match[1], host: match[2], path: match[3] || '/*' }
  }
  const g = parse(granted)
  const r = parse(requested)
  if (!g || !r) return false
  const schemeOk =
    g.scheme === '*' ? ['http', 'https', '*'].includes(r.scheme) : g.scheme === r.scheme
  const hostOk =
    g.host === '*' ||
    g.host === r.host ||
    (g.host.startsWith('*.') && (r.host === g.host.slice(2) || r.host.endsWith(g.host.slice(1))))
  const pathOk = g.path === '/*' || g.path === r.path
  return schemeOk && hostOk && pathOk
}

/**
 * This is a very basic implementation of the permissions API. Likely
 * more work will be needed to integrate with the native permissions.
 */
export class PermissionsAPI {
  private permissionMap = new Map<
    /* extensionId */ string,
    {
      permissions: chrome.runtime.ManifestPermissions[]
      origins: string[]
    }
  >()

  constructor(private ctx: ExtensionContext) {
    const handle = this.ctx.router.apiHandler()
    handle('permissions.contains', this.contains)
    handle('permissions.getAll', this.getAll)
    handle('permissions.remove', this.remove)
    handle('permissions.request', this.request)

    const sessionExtensions = ctx.session.extensions || ctx.session
    sessionExtensions.getAllExtensions().forEach((ext) => this.processExtension(ext))

    sessionExtensions.on('extension-loaded', (_event, extension) => {
      this.processExtension(extension)
    })

    sessionExtensions.on('extension-unloaded', (_event, extension) => {
      this.permissionMap.delete(extension.id)
    })
  }

  private processExtension(extension: Electron.Extension) {
    const manifest: chrome.runtime.Manifest = extension.manifest
    this.permissionMap.set(extension.id, {
      permissions: (manifest.permissions || []) as chrome.runtime.ManifestPermissions[],
      origins: manifest.host_permissions || [],
    })
  }

  private contains = (
    { extension }: ExtensionEvent,
    permissions: chrome.permissions.Permissions,
  ) => {
    const currentPermissions = this.permissionMap.get(extension.id)!
    const hasPermissions = permissions.permissions
      ? permissions.permissions.every((permission) =>
          currentPermissions.permissions.includes(permission),
        )
      : true
    const hasOrigins = permissions.origins
      ? permissions.origins.every((origin) =>
          currentPermissions.origins.some((granted) => originCovers(granted, origin)),
        )
      : true
    return hasPermissions && hasOrigins
  }

  private getAll = ({ extension }: ExtensionEvent) => {
    return this.permissionMap.get(extension.id)
  }

  private remove = ({ extension }: ExtensionEvent, permissions: chrome.permissions.Permissions) => {
    // TODO
    return true
  }

  private request = async (
    { extension }: ExtensionEvent,
    request: chrome.permissions.Permissions,
  ) => {
    const declaredPermissions = new Set([
      ...(extension.manifest.permissions || []),
      ...(extension.manifest.optional_permissions || []),
    ])

    if (request.permissions && !request.permissions.every((p) => declaredPermissions.has(p))) {
      throw new Error('Permissions request includes undeclared permission')
    }

    const granted = await this.ctx.store.requestPermissions(extension, request)
    if (!granted) return false

    const permissions = this.permissionMap.get(extension.id)!
    if (request.origins) {
      for (const origin of request.origins) {
        if (!permissions.origins.includes(origin)) {
          permissions.origins.push(origin)
        }
      }
    }
    if (request.permissions) {
      for (const permission of request.permissions) {
        if (!permissions.permissions.includes(permission)) {
          permissions.permissions.push(permission)
        }
      }
    }
    return true
  }
}
