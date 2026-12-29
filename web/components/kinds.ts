import { LaptopIcon, MonitorSmartphoneIcon, SmartphoneIcon, TabletIcon } from "lucide-react";
import type { DeviceKind } from "@/lib/types";

const KINDS = {
  phone: ["Phone", SmartphoneIcon],
  tablet: ["Tablet", TabletIcon],
  computer: ["Computer", LaptopIcon],
} as const;

export const kindOf = (kind?: DeviceKind) =>
  kind ? KINDS[kind] : (["Device", MonitorSmartphoneIcon] as const);
