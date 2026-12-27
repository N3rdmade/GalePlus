import { isFlatpak } from '$lib/api';
import { type Update } from '@tauri-apps/plugin-updater';

class UpdateState {
	next: Update | null = $state(null);
	isChecking = $state(false);

	refresh = async () => {
		if (this.isChecking) return;

		this.isChecking = true;
		this.next = null; // Beta builds are distributed separately from Gale.
		this.isChecking = false;
	};
}

const updates = new UpdateState();
export default updates;
