// Types for the vendored qrcode-generator (web/static/vendor/qrcode.js),
// loaded as a classic script that defines a global.
interface QRCodeModel {
  addData(data: string): void;
  make(): void;
  getModuleCount(): number;
  isDark(row: number, col: number): boolean;
}
declare function qrcode(typeNumber: number, errorCorrectionLevel: "L" | "M" | "Q" | "H"): QRCodeModel;
