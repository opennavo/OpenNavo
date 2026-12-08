## Nouveautés

- La Surveillance du système est désormais un espace de travail à quatre onglets. **Processus** propose des vues arborescente, en liste et par app, avec un inspecteur de processus et une recherche par port ; **Performances** ajoute des graphiques par cœur de CPU et par capteur ; **Historique** conserve des tendances de cinq secondes que vous pouvez rembobiner, épingler et faire sauter au pic ; **Connexions & ports** liste les sockets avec des filtres de protocole et d’état et relie chacun à son processus.

## Améliorations

- « Tout mettre à jour » télécharge désormais aussi à l’avance les mises à jour directes d’apps en attente, et pas seulement celles de Homebrew. Les mises à jour Sparkle, Electron, GitHub et des sites d’éditeurs n’attendent plus la fin de l’installation précédente, et l’installation réutilise le téléchargement vérifié. Les installations restent séquentielles.
- OpenNavo utilise moins de mémoire et répond plus vite : les fenêtres et vues web d’arrière-plan ne sont créées qu’en cas de besoin et libérées après inactivité, le travail lourd ne bloque plus l’interface, et les grandes listes de processus et d’apps défilent avec fluidité.
