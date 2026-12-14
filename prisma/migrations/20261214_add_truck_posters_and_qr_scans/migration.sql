-- CreateTable
CREATE TABLE IF NOT EXISTS "truck_posters" (
    "id" TEXT NOT NULL,
    "truckSlug" TEXT NOT NULL,
    "truckCode" TEXT NOT NULL,
    "driverName" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "email" TEXT,
    "city" TEXT NOT NULL,
    "state" TEXT,
    "transportHub" TEXT,
    "vehicleType" "VehicleType" NOT NULL,
    "vehicleLabel" TEXT NOT NULL,
    "capacityLabel" TEXT NOT NULL,
    "vehicleNumber" TEXT NOT NULL,
    "permitLabel" TEXT NOT NULL DEFAULT 'All India Permit',
    "stickerSize" TEXT NOT NULL DEFAULT '12x12',
    "sourceChannel" TEXT NOT NULL,
    "preferredLang" TEXT NOT NULL DEFAULT 'en',
    "posterPngUrl" TEXT,
    "stickerPdfUrl" TEXT,
    "qrTargetUrl" TEXT NOT NULL,
    "isKycVerified" BOOLEAN NOT NULL DEFAULT false,
    "formDriverLeadId" TEXT,
    "driverId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "truck_posters_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "qr_scans" (
    "id" TEXT NOT NULL,
    "truckPosterId" TEXT NOT NULL,
    "truckSlug" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'direct',
    "city" TEXT,
    "userAgent" TEXT,
    "convertedToLead" BOOLEAN NOT NULL DEFAULT false,
    "scannedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "qr_scans_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "truck_posters_truckSlug_key" ON "truck_posters"("truckSlug");
CREATE UNIQUE INDEX IF NOT EXISTS "truck_posters_truckCode_key" ON "truck_posters"("truckCode");
CREATE UNIQUE INDEX IF NOT EXISTS "truck_posters_formDriverLeadId_key" ON "truck_posters"("formDriverLeadId");
CREATE UNIQUE INDEX IF NOT EXISTS "truck_posters_driverId_key" ON "truck_posters"("driverId");
CREATE INDEX IF NOT EXISTS "truck_posters_phone_idx" ON "truck_posters"("phone");
CREATE INDEX IF NOT EXISTS "truck_posters_vehicleNumber_idx" ON "truck_posters"("vehicleNumber");
CREATE INDEX IF NOT EXISTS "truck_posters_city_vehicleType_idx" ON "truck_posters"("city", "vehicleType");

CREATE INDEX IF NOT EXISTS "qr_scans_truckPosterId_scannedAt_idx" ON "qr_scans"("truckPosterId", "scannedAt");
CREATE INDEX IF NOT EXISTS "qr_scans_truckSlug_idx" ON "qr_scans"("truckSlug");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "qr_scans" ADD CONSTRAINT "qr_scans_truckPosterId_fkey" FOREIGN KEY ("truckPosterId") REFERENCES "truck_posters"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
