import { getCryptoStartupSettings, getEhrUploadSettings, requiredPositiveInteger, requiredResourceName } from '../../shared/settings';

/**
 * Settings the service cannot run without, checked before it listens so a deployment that lacks one fails at
 * startup: the crypto and signing settings, DOCTOR_ERASURE_STALE_MINUTES (read on use by account erasure), the EHR
 * upload limits (T8-50, read on use by request_upload) and the ledger and patient tables that earnings, refills and
 * prescription signing read on use (T3-11, T3-12).
 */
export function assertDoctorStartupSettings(): void {
    getCryptoStartupSettings({ signing: true });
    requiredPositiveInteger('DOCTOR_ERASURE_STALE_MINUTES');
    requiredPositiveInteger('DOCTOR_REVIEW_LINK_SECONDS');
    getEhrUploadSettings();
    requiredResourceName('TABLE_TRANSACTIONS');
    requiredResourceName('TABLE_PATIENTS');
}
