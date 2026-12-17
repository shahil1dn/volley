<script lang="ts">
	import { onMount } from 'svelte';
	import { askedCount, connectionLost, isNewer, projectorStateUrl, waitingCount, type RoomState } from '$lib/room-client';
	import { pollBars } from '$lib/poll';
	import { feedbackResults, formatAverage, formQuestions, pointLabel, ratingLabel, SCALES } from '$lib/feedback';
	import { centreOut, wordSizeVw } from '$lib/words';
	import Brand from '$lib/Brand.svelte';
	import ThanksBackdrop from '$lib/ThanksBackdrop.svelte';
	import SlideFrame from '$lib/SlideFrame.svelte';
	import { brand } from '$lib/brand';

	let { data } = $props();

	const POLL_MS = 1000;
	// Each shrink step, and the floor below which words would be unreadable anyway.
	const FIT_STEP = 0.9;
	const MIN_FIT = 0.2;

	let room = $state<RoomState | null>(null);
	let missing = $state(false);
	let failedPolls = $state(0);
	let cloud = $state<HTMLUListElement>();
	let questionBox = $state<HTMLElement>();
	let fitBox = $state<HTMLElement>();

	const words = $derived(room?.tallies ?? []);
	const biggest = $derived(words[0]?.[1] ?? 1);
	// Tallies arrive most first, so the last is the fewest.
	const fewest = $derived(words.at(-1)?.[1] ?? 1);
	const answers = $derived(words.reduce((sum, [, count]) => sum + count, 0));
	const isPoll = $derived(room?.item?.type === 'poll');
	const bars = $derived(isPoll ? pollBars(room?.item?.settings.options, words) : []);
	// Until the host shows the results the state carries no counts (0023), so the room sees the options and
	// how many have voted: bars that fill up while people vote let late voters follow the crowd.
	const pollWaiting = $derived(isPoll && room?.itemState !== 'revealed');
	const pollOptions = $derived(isPoll && Array.isArray(room?.item?.settings.options) ? room.item.settings.options.map(String) : []);
	const mostVotes = $derived(Math.max(1, ...bars.map((bar) => bar.votes)));
	const isQna = $derived(room?.item?.type === 'qna');
	const isThanks = $derived(room?.item?.type === 'thanks');
	// A slide fills the screen, with nothing else on it (0021).
	const isSlide = $derived(room?.item?.type === 'slide');
	const isFeedback = $derived(room?.item?.type === 'feedback');
	const formItems = $derived(isFeedback ? formQuestions(room?.item?.settings) : []);
	// The state carries a form's ratings only once the host has shown them (ADR-018).
	const results = $derived(isFeedback && room?.itemState === 'revealed' ? feedbackResults(formItems, room.tallies) : null);
	const responses = $derived(room?.responses ?? 0);
	// Up to 6 questions, all at once, on a screen that can't scroll. Up to 3 sit in one row,
	// so each chart gets the full height; 4 to 6 go in two rows: 2x2 or 3x2.
	const twoRowForm = $derived(formItems.length > 3);
	const resultColumns = $derived(twoRowForm ? Math.ceil(formItems.length / 2) : Math.max(1, formItems.length));
	// Two rows of charts under the full join box get bars too short to show a shape, so once their
	// results are up the box shrinks to the address and the code: people may still join for later.
	const twoRows = $derived(results !== null && twoRowForm);
	// The projector shows one question at a time, chosen by the host; phones see the whole list.
	const shown = $derived(room?.shown ?? null);
	const waiting = $derived(room?.waiting ?? 0);
	// "Question 2 of 5" and a dot for each question (0024), so the room can follow the host from the first
	// question to the last. Past a row's worth of dots the words alone say it.
	const turn = $derived(room?.shownTurn ?? null);
	const asked = $derived(room?.asked ?? 0);
	const MOST_DOTS = 20;
	const dots = $derived(turn !== null && asked <= MOST_DOTS ? Array.from({ length: asked }, (_, d) => d + 1) : []);
	// A Q&A counts every question asked, answered or not, so the box agrees with "Question 2 of 5".
	const count = $derived(isQna ? asked : isFeedback || isPoll ? responses : answers);
	const countText = $derived(isQna ? askedCount(asked) : String(count));
	const countNoun = $derived(
		isQna ? (count === 1 ? 'question' : 'questions')
		: isPoll ? (count === 1 ? 'vote' : 'votes')
		: isFeedback ? 'answered'
		: count === 1 ? 'answer' : 'answers',
	);
	const prompt = $derived(typeof room?.item?.settings.prompt === 'string' ? room.item.settings.prompt : '');
	const address = $derived(data.joinUrl.replace(/^https?:\/\//, ''));
	// Past this, an address (a Vercel preview's runs to about 60 characters; the live one is 26) is set
	// smaller, so it wraps onto two lines in the join box rather than four.
	const LONG_ADDRESS = 32;
	// Ended takes over the join box instead, so nobody scans into a finished room.
	const ended = $derived(room?.status === 'ended');
	const note = $derived(
		ended ? ''
		: connectionLost(failedPolls) && !missing ? 'Reconnecting…'
		// Nothing is answered on a thank-you slide, so open, closed and paused mean nothing there.
		: isThanks ? ''
		: room?.status === 'frozen' ? 'Answers paused'
		: room?.status === 'lobby' ? 'Starting soon'
		: room?.itemState === 'closed' ? 'Answers closed'
		: '',
	);

	// Shrinks every word together until the cloud fits its box. Runs after the
	// DOM updates and before the browser paints, so no overflowing frame shows.
	function fitToBox(box: HTMLElement) {
		let fit = 1;
		box.style.setProperty('--fit', String(fit));
		const overflows = () => box.scrollHeight > box.clientHeight || box.scrollWidth > box.clientWidth;
		while (overflows() && fit > MIN_FIT) {
			fit *= FIT_STEP;
			box.style.setProperty('--fit', String(fit));
		}
	}

	$effect(() => {
		if (!cloud || words.length === 0) return;
		const box = cloud;
		fitToBox(box);
		const observer = new ResizeObserver(() => fitToBox(box));
		observer.observe(box);
		return () => observer.disconnect();
	});

	// A long question shrinks to fit its box the same way the cloud does.
	$effect(() => {
		if (!questionBox || !shown) return;
		const box = questionBox;
		fitToBox(box);
		const observer = new ResizeObserver(() => fitToBox(box));
		observer.observe(box);
		return () => observer.disconnect();
	});

	// A long form (up to 6 questions and their titles) or poll shrinks to fit the screen the
	// same way, again when its count changes or its results go up. Only one of them is on
	// screen at a time, so they share the one box.
	$effect(() => {
		if (!fitBox) return;
		void [formItems, results, pollOptions, bars, responses];
		const box = fitBox;
		fitToBox(box);
		const observer = new ResizeObserver(() => fitToBox(box));
		observer.observe(box);
		return () => observer.disconnect();
	});

	async function poll() {
		try {
			const response = await fetch(projectorStateUrl(data.code, Date.now()));
			if (response.status === 404) {
				missing = true;
				return;
			}
			if (!response.ok) {
				failedPolls++;
				return;
			}
			failedPolls = 0;
			const next: RoomState = await response.json();
			if (isNewer(room, next)) room = next;
		} catch {
			// Offline for a moment: keep the last cloud on screen, and say so once it lasts.
			failedPolls++;
		}
	}

	onMount(() => {
		poll();
		const timer = setInterval(() => (missing || room?.status === 'ended' ? clearInterval(timer) : poll()), POLL_MS);
		return () => clearInterval(timer);
	});
</script>

<svelte:head>
	<title>Room {data.code} · {brand.name}</title>
</svelte:head>

{#if room && isSlide && !missing && room.status !== 'ended'}
	<SlideFrame code={data.code} position={room.currentPosition} offline={connectionLost(failedPolls)} />
{/if}

<main class="host" class:host--two-rows={twoRows}>
	<header class="host__top">
		<div class="host__lead">
			<div class="host__meta"><Brand /><p class="label">Room {data.code}{room?.hostName ? ` · ${room.hostName} hosting` : ''}{note ? ` · ${note}` : ''}</p></div>
			{#if !isThanks}<h1 class="host__question" class:host__question--form={isFeedback}>{missing ? "We can't find that room" : prompt}</h1>{/if}
		</div>
		{#if ended}
			<div class="host__join host__join--ended">
				<p class="host__ended">Session ended</p>
				{#if !isThanks}<p class="host__count">{countText} {countNoun}</p>{/if}
			</div>
		{:else if !missing && !isThanks}
			<div class="host__join">
				<div class="host__qr" role="img" aria-label="QR code to join at {data.joinUrl}">{@html data.qrSvg}</div>
				<div class="host__joinInfo">
					<p class="host__joinText">Scan, or go to</p>
					<p class="host__url" class:host__url--long={address.length > LONG_ADDRESS}>{address}</p>
					<p class="host__code">{data.code}</p>
					{#if room}<p class="host__count" aria-live="polite">{countText} {countNoun}</p>{/if}
				</div>
			</div>
		{/if}
	</header>

	{#if !room && !missing}
		<p class="cloud__empty" aria-live="polite">Loading…</p>
	{:else if missing}
		<p class="cloud__empty">Check the code and try again.</p>
	{:else if isThanks}
		<ThanksBackdrop picture="projector" />
		<section class="thanks" class:thanks--alone={!data.thanks}>
			<h1 class="thanks__message">{prompt}</h1>
			{#if data.thanks}
				<div class="thanks__link">
					<div class="thanks__qr" role="img" aria-label="QR code for {data.thanks.link}">{@html data.thanks.svg}</div>
					<p class="host__url">{data.thanks.address}</p>
				</div>
			{/if}
		</section>
	{:else if isFeedback && results}
		<ol class="form-results" style:--columns={resultColumns} aria-label="Feedback results" bind:this={fitBox}>
			{#each results as result, q (q)}
				{@const most = Math.max(1, ...result.counts)}
				<li class="form-result">
					<p class="form-result__question">{result.text}</p>
					<p class="form-result__average">
						{#if result.averageTenths === null}<span class="form-result__out">No ratings</span>
						{:else}{formatAverage(result.averageTenths)} <span class="form-result__out">average out of {SCALES[result.scale].points}, from {result.total}</span>{/if}
					</p>
					<ol class="form-result__bars">
						{#each result.counts as n, i (i)}
							<li class="form-result__bar">
								<span class="visually-hidden">{ratingLabel(result.scale, i + 1)}: {n}</span>
								<span class="form-result__count" aria-hidden="true">{n}</span>
								<span class="form-result__track" aria-hidden="true"><span class="form-result__fill" style:height="{(n / most) * 100}%"></span></span>
								<span class="form-result__point" aria-hidden="true">{pointLabel(result.scale, i + 1)}</span>
							</li>
						{/each}
					</ol>
				</li>
			{/each}
		</ol>
	{:else if isFeedback}
		<section class="form-wait" aria-label="Feedback form" bind:this={fitBox}>
			<ul class="form-wait__questions">
				{#each formItems as question, q (q)}<li>{question.text} <span class="form-wait__scale">{SCALES[question.scale].name}</span></li>{/each}
			</ul>
			<div>
				<p class="form-wait__count" aria-live="polite">{responses} {responses === 1 ? 'person has' : 'people have'} answered</p>
				{#if !ended}<p class="form-wait__hint">Results show here when the host is ready.</p>{/if}
			</div>
		</section>
	{:else if pollWaiting}
		<section class="form-wait" aria-label="Poll" bind:this={fitBox}>
			<ul class="form-wait__questions">
				{#each pollOptions as option, o (o)}<li>{option}</li>{/each}
			</ul>
			<div>
				<p class="form-wait__count" aria-live="polite">{responses} {responses === 1 ? 'person has' : 'people have'} voted</p>
				{#if !ended}<p class="form-wait__hint">Results show here when the host is ready.</p>{/if}
			</div>
		</section>
	{:else if isPoll}
		<ol class="poll" aria-label="Poll results" bind:this={fitBox}>
			{#each bars as bar (bar.label)}
				<li class="poll__row">
					<span>{bar.label}</span>
					<span class="poll__count">{bar.votes} {bar.votes === 1 ? 'vote' : 'votes'}</span>
					<span class="poll__track" aria-hidden="true"><span class="poll__bar" style:width="{(bar.votes / mostVotes) * 100}%"></span></span>
				</li>
			{/each}
		</ol>
	{:else if isQna}
		{#if shown}
			<section class="qna1" aria-label="Question on screen">
				<div class="qna1__body" bind:this={questionBox} aria-live="polite">
					<p class="qna1__text">{shown[1]}</p>
					<p class="qna1__votes">{shown[2]} {shown[2] === 1 ? 'vote' : 'votes'}</p>
				</div>
				<div class="qna1__place">
					{#if dots.length > 0}
						<ol class="qna1__dots" aria-hidden="true">
							{#each dots as dot (dot)}<li class:qna1__dot--done={dot < turn!} class:qna1__dot--now={dot === turn}></li>{/each}
						</ol>
					{/if}
					{#if turn !== null}<p class="qna1__more">Question {turn} of {askedCount(asked)}</p>{/if}
				</div>
			</section>
		{:else if waiting > 0}
			<section class="qna1" aria-label="Questions waiting">
				<div class="qna1__body" aria-live="polite">
					<p class="qna1__count">{waitingCount(waiting)} {waiting === 1 ? 'question' : 'questions'} waiting</p>
					<p class="qna1__hint">Questions come up one at a time, when the host is ready.</p>
				</div>
			</section>
		{:else}
			<p class="cloud__empty">{ended ? 'No questions were asked.' : 'Questions will appear here as they come in.'}</p>
		{/if}
	{:else if words.length === 0}
		<p class="cloud__empty">{ended ? 'No answers were sent.' : 'Answers will appear here as they come in.'}</p>
	{:else}
		<ul class="cloud" aria-label="Word cloud" bind:this={cloud}>
			{#each centreOut(words) as [word, count] (word)}
				<li
					class="cloud__word"
					class:cloud__word--top={count === biggest}
					class:cloud__word--quiet={count === fewest && count !== biggest}
					style:font-size="calc(var(--fit, 1) * {wordSizeVw(count, biggest, words.length)}vw)"
				>
					{word}
				</li>
			{/each}
		</ul>
	{/if}
</main>
