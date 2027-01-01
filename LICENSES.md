# Anime Chaos: rights and credits

This public GitHub fork contains work from several sources. **There is no blanket open-source license for the game.**

| Material | Credit and terms |
| --- | --- |
| Original game, engine, UI, maps, kaiju, sounds and other inherited assets | [Kaiju Chaos by xikhar](https://github.com/xikhar/kaijuchaos/tree/4c71d594e65f462c8af1b3926f72b53c91c065ec). The upstream revision did not include a license. This fork preserves that history. GitHub's [public-fork rules](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository) do not amount to a general permission to redistribute or relicense these files. Contact the rights holders before using them elsewhere. |
| Original workshop software and its documentation under `tools/` | [MIT](tools/LICENSE). This covers the original scripts, source code, sample prompt, Docker recipe and workshop instructions, **not** model files, art, third-party libraries, services or their outputs. |
| Original Aster runtime and Motion Studio | The same [MIT license](tools/LICENSE) applies to the original code in `src/sim/{aster,choreography,correctives,costume,drape,fabric}.ts`, `src/core/heroine.ts`, `src/gpu/{aster-material,crest,hero}.ts`, `studio.html`, `src/studio/` and the new tests in `tests/`. Using them with the inherited game does not change that game's terms. |
| [Aster](public/aster.vrm) | Original character by Anime Chaos. Credit **Aster by Anime Chaos**. Follow the [VRM Public License 1.0](https://vrm.dev/en/licenses/1.0/) together with the settings embedded in the VRM. See the [design and reconstruction notes](docs/aster/README.md). |
| [Mio Starbell](public/hero.vrm) | **Mio Starbell by V5 Games**, from Netwrck. Includes the original `tools/mio.vrm` and a modified Starlight edition. Retain the required credit and follow each file's embedded VRM 1.0 license settings. |
| Blender scenes, reference art, screenshots and videos | Not part of the MIT software grant. Keep character attribution and applicable source and provider terms. The static reconstruction is not the playable mesh. |
| Dependencies | Retain the notices and licenses of the dependencies you redistribute, including [Three.js](https://github.com/mrdoob/three.js/blob/dev/LICENSE). See `package-lock.json` and `tools/aster/requirements.txt`. |

The art client is optional. It does not include API access or grant rights to upload, publish or use a generated asset. Use only references that you have permission to process with the selected services.
