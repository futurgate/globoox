import posthog from 'posthog-js'
import * as Sentry from '@sentry/nextjs'
import { hasExplicitAnalyticsOptOut } from '@/lib/cookieConsent'
import { isPrototypePath } from '@/lib/prototypePath'

import { workspaceBase } from '@/lib/translationWorkspacePath'

function skipsAnalytics(path: string) {
  return isPrototypePath(path) || path === workspaceBase || path.startsWith(workspaceBase + '/')
}

if (!skipsAnalytics(window.location.pathname)) {
  posthog.init(process.env.NEXT_PUBLIC_POSTHOG_KEY!, {
    api_host: process.env.NEXT_PUBLIC_POSTHOG_HOST,
    defaults: '2026-01-30',
    person_profiles: 'always',
    before_send: (event) => {
      if (skipsAnalytics(window.location.pathname)) return null
      if (hasExplicitAnalyticsOptOut()) {
        return null
      }

      return event
    },
  })
  // Clear any SDK-level opt-out whose consent record has since expired. The
  // stored explicit choice remains authoritative while it is fresh.
  if (hasExplicitAnalyticsOptOut()) posthog.opt_out_capturing()
  else posthog.opt_in_capturing()
}

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart
