import PDFDocument from "pdfkit";
import { PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { v4 as uuidv4 } from "uuid";

import { setting } from '../../../shared/settings';

import { getRegionalS3Client } from '../../../shared/aws-config';
import { signPrescription } from '../../../shared/prescription-signing';
import { IssuedPrescription, signedPrescriptionPayload } from './prescription-payload';

type PrescriptionData = IssuedPrescription;

export class PDFGenerator {
    // 🟢 GDPR FIX: Now accepts 'region' to ensure data residency compliance.
    public async generatePrescriptionPDF(data: PrescriptionData, region: string = "us-east-1"): 
        Promise<{ pdfUrl: string, signature: string, fhirMetadata: any }> {
        
        const signature = await this.signData(data, region);
        const pdfBuffer = await this.createPDFBuffer(data, signature);

        const s3Client = getRegionalS3Client(region);
        const isEU = region.toUpperCase() === 'EU' || region === 'eu-central-1';
        const bucketName = isEU 
            ? (setting("S3_BUCKET_PRESCRIPTIONS_EU"))
            : (setting("S3_BUCKET_PRESCRIPTIONS_US"));

        const s3Key = `prescriptions/${data.prescriptionId}.pdf`;
        await s3Client.send(new PutObjectCommand({
            Bucket: bucketName,
            Key: s3Key,
            Body: pdfBuffer,
            ContentType: "application/pdf",
            ServerSideEncryption: "AES256"
        }));

        const signedUrl = await getSignedUrl(s3Client, new GetObjectCommand({
            Bucket: bucketName, Key: s3Key
        }), { expiresIn: 900 });

        const fhirMetadata = {
            resourceType: "DocumentReference",
            id: uuidv4(),
            status: "current",
            type: { text: "Digital Prescription" },
            subject: { display: data.patientName },
            author: [{ display: data.doctorName }],
            date: data.timestamp,
            content: [{
                attachment: { contentType: "application/pdf", url: s3Key, hash: signature }
            }]
        };

        return { pdfUrl: signedUrl, signature, fhirMetadata };
    }

    private async signData(data: PrescriptionData, region: string): Promise<string> {
        // RSASSA-PKCS1-v1_5 SHA-256 with the regional key from Parameter Store (shared/prescription-signing.ts).
        // The payload builder is shared with the integrity verifier (utils/verify_signature.ts), T8-10.
        return signPrescription(signedPrescriptionPayload(data), region);
    }

    private createPDFBuffer(data: PrescriptionData, signature: string): Promise<Buffer> {
        return new Promise((resolve, reject) => {
            const doc = new PDFDocument();
            const buffers: Buffer[] = [];

            doc.on("data", buffers.push.bind(buffers));
            doc.on("end", () => resolve(Buffer.concat(buffers)));
            doc.on("error", reject);

            doc.fontSize(20).text("MediConnect Digital Prescription", { align: "center" });
            doc.moveDown();
            doc.fontSize(12).text(`Prescription ID: ${data.prescriptionId}`);
            doc.text(`Date: ${data.timestamp}`);
            doc.moveDown();
            doc.text(`Patient: ${data.patientName}`);
            doc.text(`Doctor: ${data.doctorName}`);
            doc.moveDown();
            doc.font('Helvetica-Bold').text("Medication Details:");
            doc.font('Helvetica').text(`Drug: ${data.medication}`);
            doc.text(`Dosage: ${data.dosage}`);
            doc.text(`Instructions: ${data.instructions}`);
            doc.moveDown(2);
            doc.fontSize(10).fillColor('grey').text(`Digital Signature: ${signature}`);
            doc.text("This document is digitally signed and HIPAA compliant.", { align: "center" });

            doc.end();
        });
    }
}