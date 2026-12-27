import { Transform } from 'class-transformer';
import { IsOptional, IsString, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';

// Bo'sh matn — qiymatni o'chirish (null)
const emptyToNull = (value: unknown) => (typeof value === 'string' ? value.trim() || null : value);

export class UpdateCenterDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsString()
  phone?: string;

  // Markaz profil rasmi: brauzerda kichraytirilgan PNG/JPEG/WEBP (data URL, ~500 KB gacha). null — rasmni o'chirish.
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @Matches(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/, { message: "Rasm PNG, JPG yoki WEBP bo'lishi kerak" })
  @MaxLength(700_000, { message: 'Rasm hajmi juda katta' })
  logoUrl?: string | null;

  // Ota-onalar portalida ko'rinadigan to'lov kartasi: 16 ta raqam (bo'sh joylar olib tashlanadi). null — o'chirish.
  @IsOptional()
  @Transform(({ value }) => emptyToNull(typeof value === 'string' ? value.replace(/\s/g, '') : value))
  @Matches(/^\d{16}$/, { message: "Karta raqami 16 ta raqamdan iborat bo'lishi kerak" })
  paymentCardNumber?: string | null;

  @IsOptional()
  @Transform(({ value }) => emptyToNull(value))
  @IsString()
  @MaxLength(100)
  paymentCardHolder?: string | null;
}
