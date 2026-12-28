import * as React from "react";

// A burst gets one read, plus one trailing read if more frames arrive while
// it's in flight. Don't debounce continuously: a busy stream must still advance.
export function useCoalescedRefresh(
	scope: string | null,
	refresh: (signal: AbortSignal) => Promise<void>,
) {
	const latest = React.useRef(refresh);
	React.useLayoutEffect(() => {
		latest.current = refresh;
	});
	const work = React.useMemo(() => {
		let active = false;
		let timer: number | undefined;
		let running: AbortController | undefined;
		let dirty = false;
		function schedule() {
			if (!scope || !active) return;
			dirty = true;
			if (running || timer !== undefined) return;
			timer = window.setTimeout(async () => {
				timer = undefined;
				dirty = false;
				const controller = new AbortController();
				running = controller;
				try {
					await latest.current(controller.signal);
				} finally {
					if (running === controller) {
						running = undefined;
						if (dirty) schedule();
					}
				}
			}, 300);
		}
		function cancel() {
			window.clearTimeout(timer);
			timer = undefined;
			running?.abort();
			running = undefined;
			dirty = false;
		}
		function mount() {
			active = true;
			return () => {
				active = false;
				cancel();
			};
		}
		return { schedule, cancel, mount };
	}, [scope]);
	React.useLayoutEffect(work.mount, [work]);
	return work;
}
