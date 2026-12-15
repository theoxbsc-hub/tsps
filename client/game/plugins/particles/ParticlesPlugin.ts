import { inject } from "@runelite/client/plugins/PluginInjector";
import { Plugin, type PluginDescriptor } from "@runelite/client/plugins/Plugin";
import { ParticlesConfig, type ParticleQuality } from "./ParticlesConfig";

/** What the WebGL and WebGPU particle passes read each frame. */
export interface ParticleRenderSettings {
    enabled: boolean;
    /** Emission rate multiplier: 0.35 (low), 0.65 (medium), 1.0 (high). */
    qualityScale: number;
    showSelf: boolean;
    showOtherPlayers: boolean;
}

const QUALITY_SCALE: Record<ParticleQuality, number> = { low: 0.35, medium: 0.65, high: 1 };

/**
 * Item Particles: the world-space particles and trails equipped items carry. The renderers ask
 * particleSettings() every frame, so every change applies immediately.
 */
export class ParticlesPlugin extends Plugin {
    static descriptor: PluginDescriptor = {
        name: "Item Particles",
        description: "Renders world-space particle effects and trails on equipped capes and items.",
        tags: ["particles", "cape", "cosmetics", "graphics"],
        enabledByDefault: true,
        configKey: "itemparticlesplugin",
    };

    static config = ParticlesConfig;
    private readonly config = inject(ParticlesConfig);
    private readonly current: ParticleRenderSettings = { enabled: true, qualityScale: 1, showSelf: true, showOtherPlayers: true };

    settings(): ParticleRenderSettings {
        const s = this.current;
        s.enabled = this.isEnabled();
        s.qualityScale = QUALITY_SCALE[this.config.quality() as ParticleQuality] ?? 1;
        s.showSelf = this.config.showSelf();
        s.showOtherPlayers = this.config.showOtherPlayers();
        return s;
    }

    particleSettings(): ParticleRenderSettings {
        return this.settings();
    }
}
