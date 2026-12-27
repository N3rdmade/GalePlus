<script lang="ts">
	import { healthBadge } from '$lib/diagnostics/status.svelte';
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
		<button class="health text-accent-500 relative flex justify-center rounded-lg py-2 hover:bg-primary-500/15"
			class:urgent={healthBadge.danger} class:review={!healthBadge.danger && (healthBadge.failed||healthBadge.count>0)}
			title={healthBadge.busy?'Checking mods…':healthBadge.failed?'Scan incomplete':healthBadge.count+' issues • '+healthBadge.updates+' available updates'}
			aria-label={'Diagnostics • '+healthBadge.count+' issues'} onclick={() => emit('gp-diagnostics')}>
			<Icon icon="mdi:heart-pulse" width="24" />
			{#if healthBadge.busy || healthBadge.failed || healthBadge.count || healthBadge.updates}
				<span class="issueCount">{healthBadge.busy?'…':healthBadge.failed?'!':!healthBadge.count?'↑':healthBadge.count>99?'99+':healthBadge.count}</span>
			{/if}
		</button>
	{/if}

	<!-- An inverted rounded corner to the right of the navbar to make the main content area look like it's "cut out" of the navbar and toolbar -->
	<div class="corner-notch absolute top-0 right-0 z-10 translate-x-full"></div>
</nav>

<style>
	.health.urgent {color:#ee6268}
	.health.review {color:#d99725}
	.issueCount {position:absolute;top:-2px;right:-6px;border-radius:12px;min-width:17px;padding:1px 4px;
		font-size:11px;line-height:15px;font-weight:700;background:#283040;color:#fff}
	.urgent .issueCount {background:#ba303d}
	.review .issueCount {background:#945607}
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
