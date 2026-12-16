<script lang="ts">
	// A slide on the projector (migration 0021). Its page is HTML written for a 1920x1080
	// screen, and it is treated as untrusted: it is shown in a frame sandboxed with no
	// permissions at all (no scripts, no forms, no access to this page or its cookies),
	// and a content policy inside the frame lets it load only pictures, fonts and styles
	// from this site. The frame is scaled to fill the screen, letterboxed if need be.
	import { slideDocument, SLIDE_HEIGHT, SLIDE_WIDTH } from '$lib/slide';

	let { code, position, offline = false }: { code: string; position: number; offline?: boolean } = $props();

	// Slides already fetched, by position: going back is instant, and a slide stays up
	// until the next one has arrived, so a click never flashes a blank screen.
	const slides = new Map<number, string>();
	// Slides being fetched now: asked for again before they arrive (the state check every second, or the
	// screen moving on), they aren't fetched a second time and shown twice.
	const fetching = new Set<number>();
	// The next page loads in a second frame under the one on screen and takes its place only
	// once it has loaded, fonts included: swapped straight in, a page shows for a moment with
	// its text not yet drawn. Older keys are older pages, so the frames never change order.
	type Frame = { key: number; at: number; page: string };
	let onScreen = $state<Frame | null>(null);
	let incoming = $state<Frame | null>(null);
	let nextKey = 0;
	const frames = $derived([onScreen, incoming].filter((frame): frame is Frame => frame !== null));
	let failed = $state(false);
	let stage = $state<HTMLElement>();
	let scale = $state(1);

	// A page held up by a stalled request (a font that never comes) is shown anyway after the
	// time a browser waits before drawing text in a fallback font, so Next always moves the screen.
	const LOAD_WAIT_MS = 3000;

	function show(at: number, page: string) {
		failed = false;
		if (onScreen?.at === at) {
			incoming = null;
			return;
		}
		const frame = { key: nextKey++, at, page };
		incoming = frame;
		setTimeout(() => loaded(frame), LOAD_WAIT_MS);
	}

	function loaded(frame: Frame) {
		if (incoming?.key !== frame.key) return;
		onScreen = frame;
		incoming = null;
	}

	async function load(at: number) {
		// The room's state is checked every second and asks for the same slide again; one
		// already on screen or on its way stays as it is, or its motion would replay. A note about a
		// slide that couldn't be loaded goes, since this one is up or coming.
		if ((incoming ?? onScreen)?.at === at) {
			failed = false;
			return;
		}
		// Going back shows a slide at rest, as a deck does; going forward plays what a click reveals.
		const atRest = onScreen !== null && at < onScreen.at;
		const cached = slides.get(at);
		if (cached !== undefined) return show(at, slideDocument(cached, location.origin, { atRest }));
		if (fetching.has(at)) return;
		fetching.add(at);
		try {
			for (let attempt = 0; attempt < 5 && at === position; attempt++) {
				try {
					const response = await fetch(`/api/r/${code}/slide/${at}`);
					if (response.ok) {
						const { html } = (await response.json()) as { html: string };
						slides.set(at, html);
						if (at === position) show(at, slideDocument(html, location.origin, { atRest }));
						return;
					}
				} catch {
					// Offline for a moment: try again below.
				}
				await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
			}
			if (at === position) failed = true;
		} finally {
			fetching.delete(at);
		}
	}

	$effect(() => {
		load(position);
	});

	$effect(() => {
		if (!stage) return;
		const box = stage;
		const fit = () => (scale = Math.min(box.clientWidth / SLIDE_WIDTH, box.clientHeight / SLIDE_HEIGHT));
		fit();
		const observer = new ResizeObserver(fit);
		observer.observe(box);
		return () => observer.disconnect();
	});
</script>

<div class="slide-stage" bind:this={stage}>
	{#each frames as frame (frame.key)}
		<iframe
			class="slide-frame"
			class:slide-frame--incoming={frame.key !== onScreen?.key}
			title="Slide"
			sandbox=""
			referrerpolicy="no-referrer"
			srcdoc={frame.page}
			onload={() => loaded(frame)}
			aria-hidden={frame.key !== onScreen?.key}
			style:width="{SLIDE_WIDTH}px"
			style:height="{SLIDE_HEIGHT}px"
			style:transform="translate(-50%, -50%) scale({scale})"
		></iframe>
	{/each}
	{#if failed || offline}
		<p class="slide-note" role="status">{failed ? "Can't load this slide. Trying again on the next move…" : 'Reconnecting…'}</p>
	{/if}
</div>

<style>
	.slide-stage {
		position: fixed;
		inset: 0;
		/* The bars around a slide on a screen that isn't 16:9 take the page colour, not the text colour. */
		background: var(--paper);
		overflow: hidden;
		z-index: 10;
	}
	.slide-frame {
		position: absolute;
		z-index: 1;
		left: 50%;
		top: 50%;
		border: 0;
		transform-origin: center;
		/* Opaque, so the page loading underneath never shows through a slide without a background. */
		background: var(--paper);
	}
	.slide-frame--incoming {
		z-index: 0;
	}
	.slide-note {
		position: absolute;
		right: 16px;
		bottom: 12px;
		margin: 0;
		padding: 6px 12px;
		border-radius: 8px;
		background: var(--ink);
		color: var(--paper);
		font: 600 16px/1.2 system-ui, sans-serif;
	}
</style>
