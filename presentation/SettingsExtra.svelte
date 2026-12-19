<!-- Isolate subscriptions and drafts by section. The host is narrowed once at the integration boundary. -->
<script lang="ts">
 import type {Extra,ExtraHost} from './settings-extra.ts';
 import type {SettingsHost} from './settings-host.ts';
 import Usage from './SettingsExtraUsage.svelte';
 import Learning from './SettingsExtraLearning.svelte';
 import Hooks from './SettingsExtraHooks.svelte';
 import Skills from './SettingsExtraSkills.svelte';
 import Cron from './SettingsExtraCron.svelte';
 import Bot from './SettingsExtraBot.svelte';
 let props:Omit<Extra,'H'>&{H:SettingsHost}=$props();
 const host=$derived(props.H as unknown as ExtraHost);
</script>
<div class="settings-extra">
{#if props.section==='usage-center'}<Usage {...props} H={host}/>
{:else if props.section==='learning'}<Learning {...props} H={host}/>
{:else if props.section==='hooks'}<Hooks {...props} H={host}/>
{:else if props.section==='skills'}<Skills {...props} H={host}/>
{:else if props.section==='cron'}<Cron {...props} H={host}/>
{:else if props.section==='bot'}<Bot {...props} H={host}/>
{/if}
</div>
