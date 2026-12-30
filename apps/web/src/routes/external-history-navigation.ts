import { useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getAuthSession, type AuthSession } from "../lib/auth";
import type { Selection } from "../lib/external-comparison";
import type { Revision } from "../lib/external-history";
import type { Trail } from "./external-comparison-pages";
import type { Scope } from "./external-results";

declare module "@tanstack/react-router" {
	interface HistoryState {
		historyVisit?: string;
	}
}
export type Controls = {
	runId: string;
	arm: string;
	metric: string;
	candidate: string;
	build: string;
};
export type ReturnPosition = { entry: string; focus: string } & (
	| { kind: "revision"; revision: Revision }
	| {
			kind: "history";
			controls: Controls;
			pages: Trail;
			cursor?: string;
			compare?: { visit: string; selection: Selection };
	  }
);

// The router may carry an opaque visit ID, never selectors or evidence. Unobserved
// in-memory controls are also purged by the Project and session query fences.
const sessions = new WeakMap<AuthSession, number>();
let sequence = 0;
export function sessionKey() {
	const session = getAuthSession()!;
	if (!sessions.has(session)) sessions.set(session, ++sequence);
	return sessions.get(session)!;
}
export function useHistoryNavigation(scope: Scope) {
	const client = useQueryClient();
	const session = getAuthSession()!;
	const [resource, organization, actor, project] = scope;
	const key = sessionKey();
	return useMemo(() => {
		const queryKey = [
			resource,
			organization,
			actor,
			project,
			"history-position",
			key,
		];
		return {
			get saved() {
				return client.getQueryData<ReturnPosition>(queryKey);
			},
			remember(position: ReturnPosition) {
				if (session === getAuthSession())
					client.setQueryData(queryKey, position);
			},
			forget() {
				client.removeQueries({ queryKey, exact: true });
			},
		};
	}, [resource, organization, actor, project, key, client, session]);
}
