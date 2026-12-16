# Pryx — Servidor Multiplayer

Servidor multiplayer da **Pryx** (jogo em HTML semelhante a
Roblox, com hub 3D e minijogos). Ele é um servidor **Node.js** simples que:

- serve o jogo em `index.html` (na raiz) na página inicial (`/`);
- aceita conexões **WebSocket** em `/ws` para os jogadores se verem no hub,
  andarem, pularem, usarem emotes e conversarem no chat em tempo real;
- responde `GET /health` com `{"ok":true,"players":N}` (quantos jogadores
  estão online), que o Render usa para saber se o servidor está de pé.

Nesta fase o estado fica **só na memória** do servidor: não há contas nem
banco de dados. O progresso de cada jogador (avatar, perfil, moedas, XP e
conquistas) continua salvo **no navegador de cada jogador**, como já era no
HTML. Se o servidor reiniciar, quem estiver online só precisa reconectar.

## Estrutura da pasta

```text
plataforma-de-jogos-servidor/
├── server.js          # o servidor (HTTP + WebSocket)
├── package.json       # dependência "ws" e comando "npm start"
├── render.yaml        # configuração pronta para publicar no Render (Blueprint)
├── index.html         # o jogo (HTML exportado da plataforma)
├── .gitignore
└── README.md          # este arquivo
```

## Testar localmente (no seu computador)

Pré-requisito: [Node.js](https://nodejs.org) versão 18 ou mais nova.

```bash
npm install
npm start
```

Depois abra no navegador:

- Jogo: <http://localhost:3000>
- Saúde do servidor: <http://localhost:3000/health>

Para testar o multiplayer local, abra o jogo em duas abas/janelas (ou em dois
aparelhos na mesma rede), entre no painel **Online** do jogo e conecte usando
o endereço `ws://localhost:3000/ws`. Os dois jogadores devem se ver no hub.

Para parar o servidor, aperte `Ctrl+C` no terminal.

## Publicar grátis no Render

O plano **Free** do Render roda este servidor sem pedir cartão. O caminho é:
subir esta pasta para o GitHub e conectar o repositório no Render.

### 1. Subir para o GitHub

1. Crie uma conta no [GitHub](https://github.com), se ainda não tiver.
2. Crie um repositório novo (pode ser público), por exemplo
   `plataforma-de-jogos-servidor`.
3. Envie **o conteúdo desta pasta** para a raiz do repositório — ou seja,
   `server.js`, `package.json`, `render.yaml`, `index.html` etc.
   precisam ficar na raiz, e não dentro de outra pasta. Dá para fazer isso
   pela página do repositório em **Add file > Upload files** (arraste os
   todos os arquivos de uma vez), ou com Git:

   ```bash
   git init
   git add .
   git commit -m "Servidor multiplayer da Pryx"
   git branch -M main
   git remote add origin https://github.com/SEU-USUARIO/plataforma-de-jogos-servidor.git
   git push -u origin main
   ```

   A pasta `node_modules` não precisa (nem deve) ir para o GitHub — o
   `.gitignore` já cuida disso e o Render instala as dependências sozinho.

### 2. Criar o serviço no Render

1. Crie uma conta no [Render](https://render.com) (dá para entrar com a
   conta do GitHub).
2. Clique em **New > Blueprint**, conecte o repositório que você acabou de
   criar e confirme. O Render lê o `render.yaml` desta pasta e já cria o
   serviço no plano **Free**, com o comando de início e o `/health`
   configurados.
   - Alternativa manual: **New > Web Service**, escolha o repositório e
     configure: Runtime **Node**, Build Command `npm install`,
     Start Command `npm start`, plano **Free** e Health Check Path `/health`.
3. Aguarde o primeiro deploy terminar (alguns minutos). No final, o Render
   mostra a URL pública do serviço, algo como
   `https://pryx.onrender.com`.

### 3. Conectar o jogo ao servidor

1. Pegue a URL do Render e monte o endereço WebSocket trocando `https://`
   por `wss://` e acrescentando `/ws` no final. Exemplo:
   `wss://pryx.onrender.com/ws`
2. Abra o jogo, vá ao painel **Online**, cole esse endereço e conecte.
3. Passe o mesmo endereço para quem for jogar com você. Todo mundo que
   conectar no mesmo servidor se vê no hub.

Detalhe: como o servidor também serve o jogo, quem abrir direto a URL
`https://pryx.onrender.com` no navegador já cai no jogo.
Mesmo assim, o endereço que vai no painel Online é o `wss://.../ws`.

## Limites do plano grátis

- **Dorme após 15 minutos sem tráfego.** A primeira conexão depois disso
  leva **cerca de 1 minuto** para acordar o servidor — é normal a tela de
  "conectando" demorar nessa hora. Depois que acorda, funciona normal.
- **Sem contas e sem banco de dados nesta fase:** o servidor só repassa
  posição, avatar, emotes e chat em tempo real. O progresso de cada jogador
  continua no navegador dele (com exportar/importar em JSON como backup).
- **Até 50 jogadores simultâneos** neste servidor (limite configurado no
  `server.js`). Quem tentar entrar com o servidor cheio recebe um aviso
  amigável para tentar de novo depois.
- O plano Free tem cotas mensais de uso do Render; para um grupo de amigos
  testando, costuma sobrar.

Se um dia o jogo crescer, dá para migrar para um plano pago (sem dormir) ou
adicionar contas e progresso salvos no servidor — a base é esta mesma pasta.

## Atualizar o jogo depois

Quando sair uma versão nova do HTML do jogo:

1. Substitua `index.html` pelo HTML novo (mantendo o nome
   `index.html`).
2. Faça commit e push para o GitHub (ou envie o arquivo novo pela página do
   repositório).
3. O Render detecta a mudança e faz um novo deploy automaticamente
   (`autoDeploy: true` no `render.yaml`). Em poucos minutos a URL já serve a
   versão nova — o endereço `wss://.../ws` continua o mesmo.

Para atualizar o servidor em si, o processo é igual: edite `server.js` (ou
os outros arquivos), faça push e o Render republica.

## Protocolo WebSocket (resumo)

Mensagens JSON em texto, no caminho `/ws`.

Cliente → servidor:

- `{"type":"join","name":"...","avatar":{...}}` — entrar; reenviar atualiza
  nome/avatar.
- `{"type":"move","x":0,"y":0,"z":0,"ry":0,"anim":"idle|walk|run|jump"}`
- `{"type":"chat","text":"..."}` — máximo de 200 caracteres.
- `{"type":"emote","emote":"acenar|dancar|pular|girar"}`

Servidor → cliente:

- `{"type":"welcome","id":"<id>","players":[...]}` — seu ID e quem já estava
  online.
- `{"type":"player_joined","player":{...}}`,
  `{"type":"player_updated","player":{...}}`,
  `{"type":"player_left","id":"..."}`
- `{"type":"player_moved","id":"...","x":0,"y":0,"z":0,"ry":0,"anim":"..."}`
- `{"type":"chat","id":"...","name":"...","text":"..."}` — ecoado também
  para quem enviou.
- `{"type":"emote","id":"...","emote":"..."}`
- `{"type":"error","message":"..."}`

O servidor valida nome (máx. 24 caracteres) e chat (máx. 200, sem HTML),
limita a taxa de mensagens por conexão para evitar flood e derruba conexões
mortas com heartbeat ping/pong.

## Problemas comuns

- **"Conectando..." por ~1 minuto:** o servidor gratuito estava dormindo.
  Espere acordar; se passar muito disso, abra `https://SEU-SERVICO.onrender.com/health`
  no navegador para acordar e conferir se responde `{"ok":true,...}`.
- **Não conecta de jeito nenhum:** confira se o endereço começa com `wss://`
  (com "s") e termina com `/ws`. Em página HTTPS, `ws://` sem "s" é
  bloqueado pelo navegador.
- **Deploy falhou no Render:** confira se `server.js`, `package.json` e
  `render.yaml` estão na **raiz** do repositório, e olhe os logs do serviço
  no painel do Render.
