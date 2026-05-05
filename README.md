# GSM — Game Server Manager (multi-jogos)

Painel web (Node.js + React) para **instalar, atualizar, iniciar, parar e monitorar servidores dedicados** de múltiplos jogos no Windows, usando uma arquitetura de **drivers por jogo**.

- **Pasta padrão (Windows)**: `C:\humanitz`
- **Acesso**: `http://localhost:3000/`
- **Arranque rápido**: `menu.bat`

## Funcionalidades

- **Multi-servidores**: crie vários servidores (nome, pasta, portas, jogo).
- **Multi-jogos via drivers**: cada jogo define `appId`, executável, paths, logs, capabilities e comportamento.
- **SteamCMD**: instalar/atualizar ficheiros do jogo por AppID (com progresso no painel).
- **Start/Stop/Status/Logs**: controlo e monitoramento.
- **Config pelo painel**: editor estruturado (INI/JSON conforme o driver).
- **Backup / restore** (quando suportado pelo driver).
- **Reinício automático** (quando ativado).

## Jogos suportados

- **HumanitZ**
- **Windrose**
- **Enshrouded**
- **RuneScape: Dragonwilds (Dedicated Server)**

## Requisitos

- **Windows 10/11**
- **Node.js** instalado (recomendado: LTS recente)
- **SteamCMD** (o projecto inclui scripts para instalar/usar)

## Como iniciar

### Opção A (recomendada): `menu.bat`

1. Abra `C:\humanitz\menu.bat`
2. Use:
   - **[1]** iniciar painel
   - **[7]/[9]/[A]** instalar jogos via SteamCMD (dependendo do jogo)

### Opção B: linha de comando

```bash
npm install
npm run client:build
npm start
```

Depois acesse `http://localhost:3000/`.

## SteamCMD (scripts padronizados)

Os scripts ficam em `scripts/jogo/` e chamam um helper comum:

- `scripts/jogo/steamcmd-common.bat`: baixa SteamCMD (se necessário) e executa `app_update`.
- `scripts/jogo/humanitz-steam.bat`
- `scripts/jogo/winrose-steam.bat`
- `scripts/jogo/enshrouded-steam.bat`
- `scripts/jogo/dragonwilds-steam.bat`

## Dragonwilds: mundo (XP/drop/dificuldade)

O `DedicatedServer.ini` do Dragonwilds é limitado a OwnerId/ServerName/etc. Para mudar **XP/drop/dificuldade**, você precisa mudar o **mundo (Custom Mode)** e usar o save `.sav`.

Guia oficial: [Dedicated Servers - A How-To Guide](https://dragonwilds.runescape.com/news/how-to-dedicated-servers).

Este GSM inclui uma UI para:

- **Upload de mundos (`.sav`)**
- **Selecionar o mundo ativo**

O dedicado carrega o **`.sav` mais recente** em `RSDragonwilds/Saved/SaveGames`.

## Estrutura (alto nível)

```
humanitz/
├─ server.js
├─ data/                       # users.json, sessions.json, servers.json, etc
├─ dist/                       # build do frontend
├─ public/                     # assets estáticos (game-cards, logos, etc)
├─ src/                        # frontend (React)
├─ game-drivers/               # drivers por jogo
│  ├─ registry.js
│  ├─ humanitz.driver.js
│  ├─ winrose.driver.js
│  ├─ enshrouded.driver.js
│  └─ dragonwilds.driver.js
└─ scripts/
   ├─ painel/                  # start/restart/check do painel
   └─ jogo/                    # SteamCMD scripts
```

## Como adicionar um novo jogo

1. Crie `game-drivers/<id>.driver.js`
2. Registre em `game-drivers/registry.js`
3. Defina:
   - **`id`**, **`label`**
   - **`appId`** (se usar SteamCMD)
   - **`exeName`** / `getStartCommand()`
   - **`getPaths()`** (incluindo `serverExe`, `serverDir`, `log` e, se aplicável, `gameServerSettings`)
   - **`capabilities`** (o que o painel deve habilitar)

O backend expõe os jogos em **`/api/games`** e o frontend consome essa lista para o “Criar servidor”.

## Troubleshooting

- **Tela branca / 404 em assets**: rode `npm run client:build`, reinicie o painel e faça **Ctrl+F5** no browser.
- **Porta 3000 ocupada**: use `menu.bat` → “reiniciar painel” (encerra `node.exe` e sobe de novo).
- **SteamCMD não encontrado**: rode qualquer script `*-steam.bat` (ele baixa/extrai automaticamente pelo helper).

## Licença

Projeto fornecido “como está”, sem garantias.
