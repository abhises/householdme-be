-- AlterTable
ALTER TABLE "InfoPage" ADD COLUMN     "coverImage" TEXT,
ADD COLUMN     "css" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "doc" JSONB,
ADD COLUMN     "html" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "jsonLd" TEXT,
ADD COLUMN     "published" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "seoDescription" TEXT,
ADD COLUMN     "seoTitle" TEXT;
