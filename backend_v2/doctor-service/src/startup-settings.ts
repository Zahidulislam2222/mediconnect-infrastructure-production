import { getCryptoStartupSettings, requiredPositiveInteger } from '../../shared/settings';

/**
 * Settings the service cannot run without, checked before it listens so a deployment that lacks one fails at
 * startup: the crypto and signing settings, and DOCTOR_ERASURE_STALE_MINUTES (read on use by account erasure).
 */
export function assertDoctorStartupSettings(): void {
    getCryptoStartupSettings({ signing: true });
    requiredPositiveInteger('DOCTOR_ERASURE_STALE_MINUTES');
}
