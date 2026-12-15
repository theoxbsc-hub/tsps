import { ConfigGroup, ConfigItem } from "@runelite/client/config/ConfigItem";

export type ParticleQuality = "low" | "medium" | "high";

export const ParticlesConfig = ConfigGroup("itemparticles", {
    quality: ConfigItem({
        name: "Particle density",
        description: "Controls how many particles spawn from equipped items.",
        enum: { Low: "low", Medium: "medium", High: "high" },
        default: "high" as ParticleQuality,
        position: 0,
    }),
    showSelf: ConfigItem({
        name: "Show on self",
        description: "Render item particles on your own character.",
        default: true,
        position: 1,
    }),
    showOtherPlayers: ConfigItem({
        name: "Show on other players",
        description: "Render item particles on other players.",
        default: true,
        position: 2,
    }),
});
