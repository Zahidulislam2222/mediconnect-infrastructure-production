import { getCryptoStartupSettings, getEhrUploadSettings, requiredPositiveInteger } from '../../shared/settings';

/**
 * Settings the service cannot run without, checked before it listens so a deployment that lacks one fails at
 * startup: the crypto and signing settings, DOCTOR_ERASURE_STALE_MINUTES (read on use by account erasure) and the EHR
 * upload limits (T8-50, read on use by request_upload).
 */
export function assertDoctorStartupSettings(): void {
    getCryptoStartupSettings({ signing: true });
    requiredPositiveInteger('DOCTOR_ERASURE_STALE_MINUTES');
    getEhrUploadSettings();
}
