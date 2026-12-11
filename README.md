# Eddy

Painel Android para o tablet da sala, versão 2.10.0, com app de telemóvel 1.4.0. O APK inclui a interface e liga-se ao servidor Eddy em `http://127.0.0.1:3000`. O servidor comunica com a Bridge Hue, a Sync Box e o Saros 10R. Durante uma interrupção, guarda os últimos estados confirmados. Sem presença, o ecrã fica completamente preto.

## Compilar o APK

Abre a pasta `android` no Android Studio ou corre `gradlew.bat :app:assembleDebug` nessa pasta com o JDK do Android Studio. O Gradle inclui `index.html` e `assets/` no APK. Para atualizar uma instalação anterior, usa a mesma chave de assinatura.

## Servidor no tablet

1. No Termux, prepara Node.js 20 ou superior, PM2, `curl`, `flock` e Python com `python-roborock` 6.2.1. O worker usa a sessão Roborock guardada pelo comando `roborock login` no próprio tablet.
2. Copia `server/`, `index.html` e `assets/` para `~/eddy/`. Copia `server/config.example.json` para `~/eddy/server/config.local.json` e preenche os dados dos teus aparelhos. Guarda esse ficheiro no tablet com permissões `600`.
3. Instala e abre uma vez o Termux:Boot. Copia `server/start-eddy.sh` para `~/.termux/boot/start-eddy.sh` e dá-lhe permissões `700`. Se houver um servidor anterior a ocupar a porta 3000, para-o e desativa o respetivo script de arranque antes de iniciar o Eddy.
4. Executa `~/.termux/boot/start-eddy.sh` e confirma com `curl http://127.0.0.1:3000/api/health`. Para consultar os registos, usa `PM2_HOME="$HOME/.pm2-eddy" pm2 logs eddy-server`.
5. Para permitir que a app recupere o servidor se este ficar indisponível, define `allow-external-apps = true` em `~/.termux/termux.properties`, recarrega as definições do Termux e concede à app Eddy a permissão **Executar comandos no Termux**. Define Eddy como app de início nas definições do Android para abrir o painel depois do arranque.

O Termux:Boot inicia o servidor após o arranque do Android, assim que o armazenamento do utilizador estiver disponível. O PM2 reinicia o processo se ele terminar. A app verifica a disponibilidade do serviço local. Uma falha de ligação a um aparelho é apresentada no painel.

## Tablet em modo quiosque

A versão 2.8 mantém a gestão do tablet dedicado como **Device Owner**. Com o dispositivo já preparado e o PC autorizado por USB, a configuração inicial é `adb shell dpm set-device-owner com.example.tabletprojeto2/.EddyDeviceAdmin`. Este comando depende do estado do Android e pode ser recusado se existirem contas ou outro administrador; não faz uma reposição de fábrica. Não o apliques ao telemóvel de uso pessoal.

O modo gerido fixa a Eddy como início, impede a desinstalação pelas definições e bloqueia a barra de notificações, início e recentes. O botão voltar é tratado dentro da Eddy. As barras ficam escondidas em ecrã inteiro. O menu físico de energia continua disponível para desligar ou reiniciar; após o arranque, a Eddy volta ao quiosque. A manutenção por USB continua disponível no PC anteriormente autorizado.

Não há saída de manutenção por toque na interface. Estes comandos explícitos são aceites apenas pelo shell privilegiado do Android; outras apps não têm a permissão `android.permission.DUMP` exigida pelo receiver:

```sh
# Suspender o quiosque para manutenção, conservando os dados
adb shell am broadcast -n com.example.tabletprojeto2/.EddyMaintenanceReceiver --es operation pause
# Retomar o quiosque e abrir a Eddy
adb shell am broadcast -n com.example.tabletprojeto2/.EddyMaintenanceReceiver --es operation resume
# Remover a gestão da Eddy, sem apagar o tablet
adb shell am broadcast -n com.example.tabletprojeto2/.EddyMaintenanceReceiver --es operation remove-owner
```

Em Sala, Rocky e Funções, dois toques próximos no fundo preto abrem o relógio e as fotos. Um toque isolado mantém a página; botões, sliders, mapas, seleção de luzes e folhas abertas conservam os seus gestos.

## Verificar as alterações

```sh
cd server
node --test *.test.js
python3 robot_protocol_test.py
python3 robot_worker_test.py
```

Os testes do servidor não enviam ordens à casa. No tablet, confirma o mapa e os estados reais. Depois de configurar o arranque automático, reinicia o Android e confirma que o painel está aberto e o endpoint `/api/health` responde.

Os testes de áudio e do texto falado correm com `gradlew.bat :app:testDebugUnitTest` dentro de `android`, sem reproduzir som. Para compilar ambos os APKs, usa `gradlew.bat :app:assembleDebug :mobile:assembleRelease`.

## Interface do tablet

O Rocky abre na escolha de divisões ou de uma área no mapa. A seleção guarda separadamente as divisões a aspirar e a lavar. As opções de potência e água ficam em «Ajustes».

Enquanto o Rocky trabalha, o relógio mostra a tarefa, localização confirmada, avisos e comandos contextuais. Durante uma falha de ligação, mantém a última leitura identificada como antiga e desativa os comandos. Um aviso de água limpa, quando está parado na base, fica compacto no relógio. Após 20 minutos sem novo movimento ou interação, desaparece toda a interface, incluindo fotos, avisos, controlos e notificações, e o ecrã fica completamente preto. A deteção de movimento acorda o relógio; o primeiro toque também acorda apenas o relógio e reinicia esse prazo. O servidor continua ligado. Uma falha de energia mantém a luz e voz de emergência disponíveis.

A passagem entre Sala e Rocky usa duas páginas que deslizam horizontalmente, tanto pelos separadores como pelo gesto de arrastar. A transição das letras fica reservada ao relógio. Os gestos não interferem com os sliders, a seleção de luzes ou o desenho de uma área no mapa.

A voz de emergência usa uma voz portuguesa offline quando instalada e o volume de alarme configurado no Android. As mensagens aguardam a inicialização do motor de voz; a reposição da energia cancela avisos ainda pendentes. A app respeita o volume e o modo Não incomodar.

A localização atual usa o segmento reportado pelo aspirador; o destino da ordem é guardado separadamente. Quando esse segmento não está disponível, o painel pode usar o segmento do mapa real, com a hora da leitura. Sem dados suficientes, mostra que a localização está por confirmar.

## Assistente por voz

As chamadas são «Eddy Teddy», «Hey Eddy» e «Olá Eddy»; «Eddy» isolado não ativa. O controlo **Microfone**, em Funções, liga ou desliga a captura; com o microfone desligado ainda se pode abrir o assistente, escrever e ouvir respostas. «Eddy, desliga-te» fecha a conversa sem desativar futuras chamadas. «Eddy, desliga o microfone» interrompe a captura até ser reativada no botão. Estes comandos são executados na interface sem depender da IA. Pedidos por voz passam por um filtro conservador: conversa ambiente ou um pedido sem destinatário claro fecha o assistente silenciosamente, sem resposta nem ação. Os pedidos escritos não usam esse filtro. Reconhecer as chamadas exige o detetor local ativo enquanto o microfone estiver ligado.

O assistente é opcional e começa desativado. No tablet, abre **Funções → Eddy** e ativa a escuta, concedendo a permissão do microfone. «Eddy» chama o rosto animado em ecrã inteiro; **Chamar o Eddy** permite iniciar uma conversa sem depender da deteção do nome. O detetor Vosk incluído no APK reconhece a chamada localmente. O áudio de espera não é enviado continuamente para a Internet. Depois da chamada, cada intervenção captada é enviada ao Groq para transcrição; a conversa usa o modelo configurado nesse serviço. Silenciar o assistente suspende o som e o microfone. A escuta também é suspensa quando a app deixa de estar ativa e durante a emergência.

Para configurar o servidor, copia `server/assistant.example.json` para `server/assistant.local.json`, fora do Git e com permissões `600`. Mantém `provider: "groq"` e `freeTierOnly: true`, define `enabled: true` e preenche `apiKey` com uma chave de uma conta Groq no plano gratuito. A configuração de exemplo usa `openai/gpt-oss-120b` para conversar e `whisper-large-v3-turbo` para transcrever. Estes modelos são servidos pelo Groq; não exigem uma conta OpenAI. Reinicia o servidor após alterar a configuração. Não publiques as chaves nem as incluas no APK.

A pesquisa na Internet é opcional: define `webSearch: true` e preenche `searchApiKey` com uma chave Tavily gratuita. Sem essa chave, existe acesso Tavily sem autenticação, sujeito aos limites próprios desse serviço. Os planos gratuitos têm limites de utilização; o Eddy não muda automaticamente para um serviço pago nem ativa faturação. Mantém o plano gratuito e o pagamento por utilização desativado nas contas dos fornecedores. Quando uma quota termina, a conversa, a transcrição ou a pesquisa afetada pode ficar indisponível até o serviço a renovar. Os comandos escritos reconhecidos localmente continuam disponíveis sem consumir pedidos de conversa; os comandos por voz continuam a precisar da transcrição na nuvem.

A resposta falada usa uma voz **offline de português de Portugal**, instalada no motor TTS do Android. Sem uma voz compatível, a resposta continua no ecrã. O tom e o ritmo foram ajustados; não existe um modelo de clonagem da voz da série. As respostas tratam a pessoa por tu e o texto falado remove a formatação Markdown. As fontes das pesquisas só aparecem quando forem pedidas.

Os oito focos e a sanca pertencem à mesma sala; «todas as luzes» inclui os nove pontos de luz. O diálogo conserva ordens incompletas durante a escolha: por exemplo, «desliga a luz» seguido de «a sanca». Os comandos passam por validação da ação, dos alvos e do estado dos aparelhos. Uma ordem aceite ou pendente não é apresentada como efeito físico confirmado. A conversa recente fica temporariamente na memória do servidor e expira; não é um histórico permanente. O assistente dispõe apenas das ações implementadas e não executa comandos arbitrários no tablet.

Os endpoints `/api/assistant/` só estão disponíveis no servidor local do tablet, com verificação de Host e origem. O gateway remoto de fotografias e ficheiros não os publica. A deteção da chamada é local, mas o Groq recebe as intervenções transcritas e o contexto necessário à conversa; a Tavily recebe as pesquisas públicas. Não uses o assistente para ditar credenciais ou outros dados que não queiras enviar a esses fornecedores.

### Rádio e músicas

«Põe rádio» inicia a Orbital, através da emissão HTTPS publicada pela estação. A rádio e as músicas guardadas na Família usam reprodução de áudio, com pausa, retoma e paragem por voz; o som baixa durante a conversa. A rádio pode continuar com o painel preto. Uma ordem de música por nome procura primeiro os ficheiros de áudio da Família; quando não encontra uma correspondência, pesquisa um vídeo público do YouTube.

O YouTube abre num reprodutor visível e isolado, sem a bridge de controlo da casa. Mantém os controlos, anúncios e restrições do serviço. Fecha ao chamar o Eddy, sair da app, entrar em emergência ou ficar sem presença. Retomar depois do fecho reabre o vídeo; não conserva a posição anterior. Abertura não é confirmação de reprodução: alguns vídeos impedem incorporação ou exigem tocar no botão de reprodução.

A fala está acelerada cerca de 50%. A interrupção por voz usa cancelamento de eco quando o dispositivo o disponibiliza, conservando o início do novo pedido. Sem cancelamento de eco, a interrupção exige chamar «Eddy». A deteção depende da acústica e do volume do altifalante.

## Moldura e ficheiros da família

No tablet, abre **Funções → Moldura**; no telemóvel, usa os controlos do separador **Fotos**. Ligar ou desligar a moldura é comunicado ao tablet em tempo real, com entrada ou saída das fotografias e deslocação animada do relógio. Ao ativar, a apresentação pode começar imediatamente no relógio com presença, se houver fotos. Escolhe **30 minutos, 1 hora, 3 horas ou 8 horas**. O servidor guarda a hora de fim e desliga a moldura automaticamente, mesmo com a app do telemóvel fechada ou após um reinício do servidor. Uma nova ativação renova o prazo. A alteração remota não acorda o ecrã preto por ausência.

O relógio, a data e as temperaturas continuam visíveis sobre as fotografias: a composição escolhe uma área com menos detalhe e usa uma sombra suave para manter o contraste. Cada foto fica visível cerca de dez segundos e as transições variam entre vinte animações sem repetição consecutiva. Toca numa foto para a pausar temporariamente e manter apenas o relógio. O Rocky e os avisos têm prioridade. Em repouso preto, a app deixa de apresentar e carregar fotos.

Na app Android do telemóvel, o separador **Fotos** gere a moldura. O Eddy reduz as fotos para até 2048 píxeis no lado maior e guarda cópias JPEG em `frame/`. O separador **Família** usa a pasta `family/`, dentro do mesmo diretório de dados do servidor no tablet. Os utilizadores `eddy` e `familia` têm os mesmos controlos: criar pastas e subpastas, mudar nomes, mover itens, enviar, descarregar e apagar. A eliminação de uma pasta confirma também a remoção do conteúdo. As fotos e vídeos da Família não entram na moldura. Os formatos de áudio e vídeo compatíveis com o telemóvel têm reprodução e avanço dentro da app; qualquer formato continua disponível para download. Estes acessos não expõem os controlos das luzes ou do aspirador.

A Família dispõe de 40 GB internos, até 8 GB por ficheiro e 10 000 itens. A barra mostra a percentagem da quota usada e o espaço efetivamente disponível, considerando os outros dados do tablet e uma reserva de 2 GB para o sistema. Os envios usam streaming, podem ser cancelados e não substituem itens com o mesmo nome. O catálogo anterior é migrado mantendo os ficheiros existentes; os nomes e a hierarquia são metadados, e os bytes permanecem em ficheiros identificados por UUID. A migração futura para cartão SD ainda requer a configuração do respetivo armazenamento.

Na app Android, **Enviar pasta** abre o seletor de pastas do sistema. Só a pasta escolhida é lida; o envio preserva os nomes, subpastas e pastas vazias, até 32 níveis e dentro dos limites de itens e armazenamento. Se já existir uma pasta com o mesmo nome no destino, é criada outra com um sufixo. A app mostra o progresso e permite cancelar. O cancelamento ou uma falha conserva os ficheiros e pastas já enviados; não desfaz a cópia parcial. A ligação privada mantém-se durante o seletor e a transferência.

Para compilar o APK do telemóvel, corre `gradlew.bat :mobile:assembleDebug` dentro de `android`. O ícone e a interface usam a figura geométrica do Eddy. Inclui o motor de rede privado no AAR ARM64 em `android/mobile/libs/`; os fontes, dependências fixadas, testes e instruções para o reconstruir estão em [android/tunnel](android/tunnel/README.md). O APK inclui os avisos de distribuição das bibliotecas.

Cada instalação do APK do telemóvel configura o endereço privado do tablet, o utilizador e a palavra-passe no ecrã **Configurar acesso**. O Android Keystore protege a configuração guardada no telemóvel. A autorização individual da rede privada continua obrigatória. O APK não inclui credenciais da casa.

O APK do tablet pode ler o endereço local do Pioneer de `android/tablet-local.properties` (propriedade `pioneerAddress`, ignorada pelo Git). O servidor corre no tablet e lê a configuração privada em `server/config.local.json` e `server/assistant.local.json`. Usa os ficheiros de exemplo como referência.

Para a instalação habitual, usa `:mobile:assembleRelease` com uma chave própria. A configuração opcional `android/mobile-signing.properties` contém `storeFile`, `storePassword`, `keyAlias` e `keyPassword`; fica fora do Git, tal como a chave. Conserva ambos para assinar futuras atualizações. A versão release do telemóvel e o APK de desenvolvimento do tablet são instalados sem depuração.

### Acesso pelo telemóvel

1. Cria uma [rede pessoal Tailscale](https://login.tailscale.com/start) com a tua conta. Para uma rede nova dedicada ao Eddy, abre [Access Controls](https://login.tailscale.com/admin/acls) e usa a política abaixo. Permite apenas a porta 8787 do tablet. Numa rede existente, integra esta regra sem manter permissões abrangentes que permitam aceder às restantes portas do tablet.

   ```json
   {
     "tagOwners": { "tag:eddy-fotos": ["autogroup:owner"] },
     "grants": [
       { "src": ["autogroup:member"], "dst": ["tag:eddy-fotos"], "ip": ["tcp:8787"] }
     ]
   }
   ```

2. Instala Tailscale no [tablet Android](https://tailscale.com/docs/install/android). Nos telemóveis, instala apenas a Eddy 1.4.0: a ligação privada já vem incluída. Na lista [Machines](https://login.tailscale.com/admin/machines), aplica a etiqueta `tag:eddy-fotos` apenas ao tablet e copia o IPv4 Tailscale do tablet.
3. No Termux do tablet, corre os comandos abaixo com esse endereço. Guarda as palavras-passe de `eddy` e `familia` geradas. O separador «Funções» apresenta o endereço depois de o servidor reiniciar.

   ```sh
   cd ~/eddy/server
   node frame-admin-setup.cjs IP_TAILSCALE_DO_TABLET --family
   PM2_HOME="$HOME/.pm2-eddy" pm2 restart eddy-server
   ```

4. Abre a Eddy no telemóvel. Na primeira utilização, a app mostra um QR code e uma ligação de autorização. Abre esse pedido no teu PC ou noutro telemóvel e autoriza-o com a tua conta principal da rede da família, mantendo a Eddy aberta. O telemóvel que está a ser autorizado não precisa de abrir o navegador nem de iniciar sessão Google. Quando a autorização termina, a Eddy entra automaticamente nas fotos e ficheiros.
5. Repete a autorização para os telemóveis dos pais com a tua conta principal. Cada instalação mantém a sua própria chave privada. O utilizador de ficheiros `familia`, incluído na configuração privada do APK, tem os mesmos controlos de ficheiros e fotos que `eddy`. Testa os envios em casa e por dados móveis.

Para um teste por USB antes do Tailscale, executa `node frame-admin-setup.cjs` sem IP, reinicia o servidor e faz `adb forward tcp:8787 tcp:8787` no PC. Abre `http://127.0.0.1:8787/` no navegador do PC. Quando adicionares o endereço do tablet, a palavra-passe continua a mesma. Usa `--rotate` apenas para a substituir.

O servidor de controlo da casa escuta apenas `127.0.0.1:3000`. A gestão de ficheiros escuta `127.0.0.1:8787` e, depois de configurado, o endereço Tailscale exato do tablet na porta 8787. Não escuta `0.0.0.0` nem o endereço Wi-Fi. O cliente Tailscale Android entrega as ligações ao endereço da interface VPN do Android; não as redireciona automaticamente para o loopback. Se o servidor arrancar antes dessa interface, mantém o acesso local e tenta abrir o endereço privado de dois em dois segundos. Parar o servidor cancela essas tentativas e fecha os dois acessos. Ambos partilham o limite de tentativas de autenticação.

A Eddy 1.4.0 usa o `tsnet` oficial dentro do próprio processo. A ligação serve apenas a app e não cria uma VPN global do Android. Abrir a Eddy inicia a ligação; sair encerra-a após três segundos, conservando-a durante o seletor de ficheiros ou transferências em curso. Voltar à app usa a identidade guardada no armazenamento privado sem cópias de segurança. Terminar o processo também termina os seus sockets; não existe uma app VPN externa para ficar ligada.

O transporte HTTP da interface usa apenas um proxy em `127.0.0.1`, numa porta aleatória e com uma chave de execução de 256 bits exigida em cada pedido. O proxy só alcança o endereço privado configurado, na porta 8787, pelo túnel WireGuard. Não existe encaminhamento para a Internet pública nem para a porta 3000. Host, Origin, destino e chave são verificados; os vídeos e ficheiros usam streaming e conservam os pedidos Range. A identidade de rede é individual por instalação. O APK não inclui chaves de adesão ou administração do Tailscale.

O Tailscale do tablet mantém-se ligado para receber ligações remotas. Não são necessárias portas públicas no router. Após 20 palavras-passe inválidas numa janela de 30 segundos, o gateway suspende temporariamente as verificações. Ativa a autenticação de dois fatores na conta usada para autorizar o acesso, mantém os aparelhos atualizados e convida apenas as contas pretendidas.
