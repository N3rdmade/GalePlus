<script lang="ts">
	import Icon from '@iconify/svelte';
	import { emit } from '@tauri-apps/api/event';
	import NavbarLink from './NavbarLink.svelte';
	import { m } from '$lib/paraglide/messages';
	import games from '$lib/state/game.svelte';
	import { loaderSupportsModpacks } from '$lib/util';

	const modpacksDisabled = $derived(
		!games.active || !loaderSupportsModpacks(games.active.modLoader)
	);

	const links = $derived([
		{
			to: '/',
			icon: 'mdi:account-circle',
			tooltip: m.navBar_link_profile()
		},
		{
			to: '/browse',
			icon: 'mdi:store-search',
			tooltip: m.navBar_link_browse()
		},
		{
			to: '/config',
			icon: 'mdi:file-cog',
			tooltip: m.navBar_link_config()
		},
		{
			to: '/modpack',
			icon: 'mdi:package-variant',
			tooltip: modpacksDisabled ? m.navBar_link_modpack_disabled() : m.navBar_link_modpack(),
			outline: false,
			disabled: modpacksDisabled
		},
		{
			to: '/prefs',
			icon: 'mdi:cog',
			tooltip: m.navBar_link_prefs()
		}
	]);
</script>

<nav class="dark:bg-primary-900 bg-primary-100 relative flex shrink-0 flex-col gap-2 px-3">
	{#each links as link (link.to)}
		<NavbarLink {...link} />
	{/each}

	{#if games.active?.slug === 'peak' || games.active?.slug === 'lethal-company'}
		<button class="text-accent-500 flex justify-center rounded-lg py-2 hover:bg-primary-500/15" title="Diagnostics" aria-label="Diagnostics" onclick={() => emit('gp-diagnostics')}>
			<Icon icon="mdi:heart-pulse" width="24" />
		</button>
	{/if}

	<!-- An inverted rounded corner to the right of the navbar to make the main content area look like it's "cut out" of the navbar and toolbar -->
	<div class="corner-notch absolute top-0 right-0 z-10 translate-x-full"></div>
</nav>

<style>
	.corner-notch {
		--size: var(--radius-2xl);

		height: var(--size);
		width: var(--size);
		background: radial-gradient(
			circle at var(--size) var(--size),
			transparent var(--size),
			var(--color-primary-100) calc(var(--size) + 1px)
		);
	}

	:global(.dark) .corner-notch {
		background: radial-gradient(
			circle at var(--size) var(--size),
			transparent var(--size),
			var(--color-primary-900) calc(var(--size) + 1px)
		);
	}
</style>
