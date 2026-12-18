'use client';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@strawboss/api';
import { apiClient } from '@/lib/api';
import { clientLogger } from '@/lib/client-logger';

/**
 * Live-ish refresh of the dashboard WITHOUT Supabase Realtime.
 *
 * WHY: the dashboard used to hold a Realtime Postgres-changes channel on nine tables.
 * Only `trip_requests` was ever in the `supabase_realtime` publication, so eight of those
 * subscriptions never delivered anything — yet the channel kept Supabase decoding the
 * whole WAL for us (`realtime.list_changes`, ~16% of all database time). On the small
 * DB host that was memory and CPU it could not spare during the 14/15/18 Dec 2026
 * outages, when Postgres and Auth stalled and nobody could log in.
 *
 * NOW: admins and dispatchers poll `GET /trip-requests/changes` every 30 s while the tab
 * is visible. It returns a tiny fingerprint; only when it moves are the request and trip
 * lists invalidated. Everything else refreshes as before — on window focus, after
 * `staleTime`, and through each mutation's own invalidation.
 *
 * The status API (`useRealtimeStatus`) is unchanged so the banner and the map's live pill
 * keep working; it now reports whether the poll reaches the server.
 */

const POLL_MS = 30_000;
/** Consecutive failed polls after which the banner says the connection is lost. */
const DISCONNECTED_AFTER_FAILURES = 4;
/** Outside the ['tripRequests'] prefix on purpose: invalidating the lists must not refetch it. */
const CHANGES_KEY = ['tripRequestChanges'] as const;

export type RealtimeStatus = 'connected' | 'reconnecting' | 'disconnected';

interface RealtimeContextValue {
  realtimeStatus: RealtimeStatus;
  reconnect: () => void;
}

const RealtimeContext = createContext<RealtimeContextValue>({
  realtimeStatus: 'connected',
  reconnect: () => undefined,
});

export function useRealtimeStatus() {
  return useContext(RealtimeContext);
}

function statusFor(failures: number): RealtimeStatus {
  if (failures === 0) return 'connected';
  return failures >= DISCONNECTED_AFTER_FAILURES ? 'disconnected' : 'reconnecting';
}

export function RealtimeProvider({
  children,
  pollChanges = false,
}: {
  children: React.ReactNode;
  /** Only roles that may call GET /trip-requests/changes (admin, dispatcher) poll. */
  pollChanges?: boolean;
}) {
  const queryClient = useQueryClient();
  const [failures, setFailures] = useState(0);
  const failuresRef = useRef(0);
  const lastVersionRef = useRef<string | null>(null);

  const { data, refetch } = useQuery({
    queryKey: CHANGES_KEY,
    enabled: pollChanges,
    refetchInterval: POLL_MS,
    refetchIntervalInBackground: false,
    retry: false,
    staleTime: 0,
    queryFn: async () => {
      try {
        const res = await apiClient.get<{ version: string }>('/api/v1/trip-requests/changes');
        if (failuresRef.current >= DISCONNECTED_AFTER_FAILURES) {
          clientLogger.info('Change poll recovered', { failures: failuresRef.current });
          // Back after an outage: anything on screen may be stale.
          void queryClient.invalidateQueries();
        }
        failuresRef.current = 0;
        setFailures(0);
        return res;
      } catch (err) {
        failuresRef.current += 1;
        setFailures(failuresRef.current);
        if (failuresRef.current === DISCONNECTED_AFTER_FAILURES) {
          clientLogger.warn('Change poll failing', {
            failures: failuresRef.current,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        throw err;
      }
    },
  });

  const version = data?.version;
  useEffect(() => {
    if (version === undefined) return;
    if (lastVersionRef.current !== null && lastVersionRef.current !== version) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.tripRequests.all });
      // Aux rows join their live trip: a trip status change moves the fingerprint too.
      void queryClient.invalidateQueries({ queryKey: queryKeys.trips.all });
    }
    lastVersionRef.current = version;
  }, [version, queryClient]);

  const reconnect = useCallback(() => {
    void refetch();
  }, [refetch]);

  const realtimeStatus: RealtimeStatus = pollChanges ? statusFor(failures) : 'connected';

  return (
    <RealtimeContext.Provider value={{ realtimeStatus, reconnect }}>
      {children}
    </RealtimeContext.Provider>
  );
}
