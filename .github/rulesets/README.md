# Rulesets del repositorio

Definiciones de [rulesets de GitHub](https://docs.github.com/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets) versionadas aquí para revisarlas en PR. **No se aplican solas**: un administrador las importa una vez.

| Archivo | Aplica a | Reglas |
| --- | --- | --- |
| `main-branch.json` | rama por defecto (`main`) | Sin borrado ni force-push. Cambios solo por PR con 1 aprobación, que se descarta si llegan commits nuevos, y con todas las conversaciones resueltas. Merge o squash. Checks obligatorios y la rama al día con `main`: `build (22)`, `build (24)`, `docker`, `Analyze (javascript-typescript)`, `Analyze (actions)` y `DCO`. |
| `release-tags.json` | tags `v*` | Un tag de versión publicado no se borra, mueve ni sobrescribe. |

Los administradores del repositorio (rol `Admin`, id 5) pueden saltarse las reglas de `main` **solo a través de un PR** (`bypass_mode: pull_request`): así el dueño de un repositorio con un solo mantenedor puede fusionar sus propios PRs, que GitHub no le deja aprobar, pero nunca empujar directo a `main`. En los tags la excepción es total, para corregir un tag mal creado.

## Importar

En GitHub: **Settings → Rules → Rulesets → New ruleset → Import a ruleset**, y elige el archivo.

O con la CLI (requiere permisos de administrador):

```bash
gh api -X POST repos/Smejia11/QueueApi/rulesets --input .github/rulesets/main-branch.json
```

```bash
gh api -X POST repos/Smejia11/QueueApi/rulesets --input .github/rulesets/release-tags.json
```

Para cambiar uno ya importado, edita el JSON aquí y aplica la versión nueva con `PUT repos/Smejia11/QueueApi/rulesets/<id>` (el id sale de `gh api repos/Smejia11/QueueApi/rulesets`).

## Antes de activarlo

- Los nombres de los checks deben coincidir con los que muestra GitHub en un PR. Si cambias la matriz de Node en `ci.yml` (por ejemplo, para añadir Node 26), actualiza la lista o los PRs quedarán bloqueados esperando un check que ya no existe.
- `DCO` obliga a firmar cada commit (`git commit -s`). Si no quieres esa exigencia, quita esa entrada.
- Para probar sin bloquear a nadie, cambia `enforcement` a `evaluate` (requiere GitHub Enterprise) o a `disabled`, e impórtalo así primero.
